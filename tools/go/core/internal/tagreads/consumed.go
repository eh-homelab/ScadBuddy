package tagreads

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/openprinttag"
)

// ConsumedPath plans the write of an OpenPrintTag tag's consumed weight (#8067). The ScadBuddy
// app reads the tag's whole memory and posts it with the spool the tag is bound to; core
// answers the aux blocks to write, each with its old and new bytes. The app checks the lock
// status and the old bytes, writes, and reads every block back. Core writes nothing: no tag
// row, no spool, no history.
const ConsumedPath = "/api/v1/filament/tags/openprinttag/consumed-weight"

const (
	// memoryMax bounds the tag memory the route takes: an ICODE SLIX2 has 320 bytes; the
	// larger NFC-V tags hold a few KiB.
	memoryMax = 8192
	// blockSizeMax bounds an ISO 15693 block's size, which a tag's GET SYSTEM INFO gives as
	// at most 32 bytes.
	blockSizeMax = 32
)

var uuidPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// consumedIn is the route's body, checked.
type consumedIn struct {
	// uid is the cleaned UID: 16 hex digits.
	uid, spoolID string
	memory       []byte
	blockSize    int
}

func parseConsumed(raw []byte) (consumedIn, *httpx.Problem) {
	invalid := func(loc, msg string) (consumedIn, *httpx.Problem) {
		p := httpx.Invalid(httpx.Issue{Loc: []string{"body", loc}, Msg: msg})
		p.Extensions = append(p.Extensions, httpx.Field{Key: "code", Value: "openprinttag_invalid"})
		return consumedIn{}, p
	}
	var body struct {
		UID       *string `json:"uid"`
		SpoolID   *string `json:"spool_id"`
		MemoryHex *string `json:"memory_hex"`
		BlockSize *int    `json:"block_size"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return invalid("body", "the body is a JSON object")
	}
	var out consumedIn
	if body.UID == nil || len(*body.UID) > 64 || len(hexDigits(*body.UID)) != 16 {
		return invalid("uid", "an NFC-V UID is 8 bytes")
	}
	out.uid = CleanUID(*body.UID)
	if body.SpoolID == nil || !uuidPattern.MatchString(*body.SpoolID) {
		return invalid("spool_id", "spool_id is the id of the spool the tag is bound to")
	}
	out.spoolID = strings.ToLower(*body.SpoolID)
	if body.MemoryHex == nil || len(*body.MemoryHex) > 2*memoryMax {
		return invalid("memory_hex", "memory_hex is the tag's memory as hex, at most 8 KiB")
	}
	memory, err := hex.DecodeString(*body.MemoryHex)
	if err != nil || len(memory) == 0 {
		return invalid("memory_hex", "memory_hex is the tag's memory as hex, at most 8 KiB")
	}
	out.memory = memory
	if body.BlockSize == nil || *body.BlockSize < 1 || *body.BlockSize > blockSizeMax {
		return invalid("block_size", "block_size is the tag's block size in bytes, 1 to 32")
	}
	out.blockSize = *body.BlockSize
	return out, nil
}

// fullWeightMax bounds the full net weight a write plan takes, in grams. A larger value, or one
// that is not finite, is no spool's weight, and its rounded grams would not fit an int64.
const fullWeightMax = 1e6

// consumedOf is the consumed weight in whole grams: the full net weight less what is left, from
// 0 to the full weight (main_fields.yaml: remaining = netto full weight - consumed). ok is false
// when full is not a full weight: not finite, at most 0, or above fullWeightMax.
func consumedOf(full, left float64) (grams int64, ok bool) {
	if math.IsNaN(full) || full <= 0 || full > fullWeightMax {
		return 0, false
	}
	return int64(math.Round(min(max(full-left, 0), full))), true
}

// consumedFrom is consumedOf from the tag's full net weight, else from the spool's label
// weight when the tag gives none or consumedOf refuses the tag's. ok is false when neither
// is a full weight.
func consumedFrom(tag, label *float64, left float64) (grams int64, ok bool) {
	for _, full := range []*float64{tag, label} {
		if full == nil {
			continue
		}
		if grams, ok = consumedOf(*full, left); ok {
			return grams, true
		}
	}
	return 0, false
}

func (s *Reads) consumed(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	raw, err := io.ReadAll(io.LimitReader(r.Body, 4*memoryMax))
	if err != nil {
		httpx.WriteProblem(w, r, problem(http.StatusBadRequest, "body_unread", "the body could not be read"))
		return
	}
	in, p := parseConsumed(raw)
	if p != nil {
		httpx.WriteProblem(w, r, p)
		return
	}
	uid, _ := hex.DecodeString(in.uid)
	tag, err := openprinttag.Decode(in.memory, uid)
	if err != nil {
		httpx.WriteProblem(w, r, problem(http.StatusUnprocessableEntity, "openprinttag_unreadable", err.Error()))
		return
	}
	var tagID string
	var spoolID *string
	var left, label *float64
	err = s.Pool.QueryRow(ctx, `SELECT u.tag_id::text, b.spool_id::text, s.grams_left, s.label_weight_g::float8
 FROM filament_tag_uids u
 LEFT JOIN filament_tag_bindings b ON b.tag_id = u.tag_id AND b.unbound_at IS NULL
 LEFT JOIN filament_spools s ON s.id = b.spool_id
 WHERE u.uid = $1`, in.uid).Scan(&tagID, &spoolID, &left, &label)
	if errors.Is(err, pgx.ErrNoRows) {
		httpx.WriteProblem(w, r, problem(http.StatusNotFound, "tag_not_found", "ScadBuddy has no tag of this UID; scan it first"))
		return
	}
	if err != nil {
		writeError(w, r, err)
		return
	}
	if spoolID == nil || *spoolID != in.spoolID {
		httpx.WriteProblem(w, r, problem(http.StatusConflict, "tag_not_on_spool", "this tag is not bound to that spool"))
		return
	}
	if left == nil {
		httpx.WriteProblem(w, r, problem(http.StatusConflict, "spool_weight_unknown", "the spool's weight left is not known; weigh it first"))
		return
	}
	grams, ok := consumedFrom(tag.NettoFullWeight(), label, *left)
	if !ok {
		httpx.WriteProblem(w, r, problem(http.StatusConflict, "no_full_weight", "neither the tag nor the spool gives the full net weight"))
		return
	}
	plan, err := openprinttag.SetConsumed(in.memory, in.blockSize, grams)
	switch {
	case errors.Is(err, openprinttag.ErrNoAux):
		httpx.WriteProblem(w, r, problem(http.StatusUnprocessableEntity, "no_aux_region", err.Error()))
		return
	case errors.Is(err, openprinttag.ErrAuxUnreadable):
		httpx.WriteProblem(w, r, problem(http.StatusUnprocessableEntity, "aux_unreadable", err.Error()))
		return
	case errors.Is(err, openprinttag.ErrNoRoom):
		httpx.WriteProblem(w, r, problem(http.StatusUnprocessableEntity, "aux_full", err.Error()))
		return
	case err != nil:
		httpx.WriteProblem(w, r, problem(http.StatusUnprocessableEntity, "openprinttag_unreadable", err.Error()))
		return
	}
	type write struct {
		Block  int    `json:"block"`
		OldHex string `json:"old_hex"`
		NewHex string `json:"new_hex"`
	}
	writes := []write{}
	for _, b := range plan.Writes {
		writes = append(writes, write{b.Block, hex.EncodeToString(b.Old), hex.EncodeToString(b.New)})
	}
	_ = httpx.WriteJSON(w, map[string]any{
		"tag_id":                     tagID,
		"consumed_weight_g":          grams,
		"previous_consumed_weight_g": plan.Previous,
		"block_size":                 plan.BlockSize,
		"aux_first_block":            plan.AuxFirst,
		"aux_last_block":             plan.AuxLast,
		"writes":                     writes,
	})
}
