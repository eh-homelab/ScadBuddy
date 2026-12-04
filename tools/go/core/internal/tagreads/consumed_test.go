package tagreads

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/openprinttag"
)

func TestConsumedIsTheFullWeightLessWhatIsLeftInWholeGrams(t *testing.T) {
	for _, c := range []struct {
		full, left float64
		want       int64
	}{
		{1012, 762.4, 250},
		{1000, 1000, 0},
		{1000, 1100, 0},  // more left than the full weight: none consumed
		{1000, -5, 1000}, // a scale's drift below zero: all of it
		{999.6, 0, 1000},
	} {
		if got, ok := consumedOf(c.full, c.left); !ok || got != c.want {
			t.Errorf("consumedOf(%v, %v) = %d, %v, want %d, true", c.full, c.left, got, ok, c.want)
		}
	}
}

func TestAFullWeightThatIsNoSpoolsHasNoConsumedWeight(t *testing.T) {
	for _, full := range []float64{1e300, fullWeightMax + 1, math.Inf(1), math.NaN(), 0, -5} {
		if got, ok := consumedOf(full, 100); ok {
			t.Errorf("consumedOf(%v, 100) = %d, true, want false", full, got)
		}
	}
}

func TestATagFullWeightThatIsNoSpoolsFallsBackToTheLabelWeight(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	for _, c := range []struct {
		name       string
		tag, label *float64
		want       int64
		wantOK     bool
	}{
		{"the tag's weight", f(1000), f(800), 900, true},
		{"no tag weight", nil, f(800), 700, true},
		{"a tag weight of 0", f(0), f(800), 700, true},
		{"a tag weight past the bound", f(fullWeightMax + 1), f(800), 700, true},
		{"a tag weight that is not finite", f(math.NaN()), f(800), 700, true},
		{"neither weight", f(0), nil, 0, false},
		{"no weight at all", nil, nil, 0, false},
		{"a label weight that is no spool's", f(-1), f(math.Inf(1)), 0, false},
	} {
		got, ok := consumedFrom(c.tag, c.label, 100)
		if ok != c.wantOK || got != c.want {
			t.Errorf("%s: consumedFrom = %d, %v, want %d, %v", c.name, got, ok, c.want, c.wantOK)
		}
	}
}

func TestAConsumedBodyIsChecked(t *testing.T) {
	good := `{"uid":"bc:6f:2f:66:08:01:04:e0","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e1400201","block_size":4}`
	if in, p := parseConsumed([]byte(good)); p != nil || in.uid != "BC6F2F66080104E0" || len(in.memory) != 4 || in.blockSize != 4 {
		t.Errorf("%+v %v", in, p)
	}
	for name, body := range map[string]string{
		"no uid":         `{"spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e1400201","block_size":4}`,
		"short uid":      `{"uid":"0102","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e1400201","block_size":4}`,
		"no spool":       `{"uid":"bc6f2f66080104e0","memory_hex":"e1400201","block_size":4}`,
		"odd hex":        `{"uid":"bc6f2f66080104e0","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e140020","block_size":4}`,
		"too big":        `{"uid":"bc6f2f66080104e0","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"` + strings.Repeat("00", memoryMax+4) + `","block_size":4}`,
		"block size 0":   `{"uid":"bc6f2f66080104e0","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e1400201","block_size":0}`,
		"block size 64":  `{"uid":"bc6f2f66080104e0","spool_id":"00000000-0000-0000-0000-000000000001","memory_hex":"e1400201","block_size":64}`,
		"not an object":  `[]`,
		"spool not uuid": `{"uid":"bc6f2f66080104e0","spool_id":"S-12","memory_hex":"e1400201","block_size":4}`,
	} {
		if _, p := parseConsumed([]byte(body)); p == nil || p.Status != http.StatusUnprocessableEntity {
			t.Errorf("%s: %v", name, p)
		}
	}
}

func optImage(t *testing.T) []byte {
	t.Helper()
	image, err := os.ReadFile(filepath.Join("..", "openprinttag", "testdata", "encode_decode_01_data.bin"))
	if err != nil {
		t.Fatal(err)
	}
	return image
}

// consumedPost posts a write plan request for spool to the harness's route.
func (h *harness) consumedPost(spool string, image []byte) (int, map[string]any) {
	h.t.Helper()
	raw, _ := json.Marshal(map[string]any{"uid": optUID, "spool_id": spool, "memory_hex": hex.EncodeToString(image), "block_size": 4})
	res, err := http.Post(strings.TrimSuffix(h.url, Path)+ConsumedPath, "application/json", bytes.NewReader(raw))
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

// boundOptSpool makes vector 01's tag, a spool with gramsLeft (nil for none), and binds them.
func (h *harness) boundOptSpool(gramsLeft any) string {
	h.t.Helper()
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', 'BC6F2F66080104E0') RETURNING id::text")
	spool := h.spool(gramsLeft)
	h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id) VALUES ($1::uuid, $2::uuid)", tag, spool)
	return spool
}

// spool makes a spool of a material of its own with gramsLeft.
func (h *harness) spool(gramsLeft any) string {
	h.t.Helper()
	material := h.one("INSERT INTO filament_materials (name) VALUES ('OPT ' || gen_random_uuid()) RETURNING id::text")
	return h.one("INSERT INTO filament_spools (material_id, grams_left) VALUES ($1::uuid, $2) RETURNING id::text",
		material, gramsLeft).(string)
}

func TestTheWritePlanSetsTheBoundSpoolsConsumedWeight(t *testing.T) {
	h := newHarness(t)
	spool := h.boundOptSpool(762.0)
	image := optImage(t)
	status, answer := h.consumedPost(spool, image)
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	// Vector 01's net weight is 1012 g: 1012 - 762 = 250 g consumed.
	if answer["consumed_weight_g"] != float64(250) || answer["previous_consumed_weight_g"] != nil ||
		answer["aux_first_block"] != float64(69) || answer["aux_last_block"] != float64(77) {
		t.Errorf("answer = %v", answer)
	}
	writes, _ := answer["writes"].([]any)
	if len(writes) == 0 {
		t.Fatalf("writes = %v", answer["writes"])
	}
	for _, one := range writes {
		w := one.(map[string]any)
		block := int(w["block"].(float64))
		old, _ := hex.DecodeString(w["old_hex"].(string))
		next, _ := hex.DecodeString(w["new_hex"].(string))
		if !bytes.Equal(old, image[block*4:block*4+4]) {
			t.Errorf("block %d old %x", block, old)
		}
		copy(image[block*4:], next)
	}
	tag, err := openprinttag.Decode(image, nil)
	if err != nil || tag.ConsumedWeight() == nil || *tag.ConsumedWeight() != 250 {
		t.Errorf("after: %v %v", tag.Aux, err)
	}
}

func TestTheWritePlanIsOnlyForTheTagsSpool(t *testing.T) {
	h := newHarness(t)
	h.boundOptSpool(762.0)
	other := h.spool(500.0)
	if status, answer := h.consumedPost(other, optImage(t)); status != http.StatusConflict || answer["code"] != "tag_not_on_spool" {
		t.Errorf("%d %v", status, answer)
	}
}

func TestTheWritePlanNeedsAKnownTagAndWeight(t *testing.T) {
	h := newHarness(t)
	if status, answer := h.consumedPost("00000000-0000-0000-0000-000000000001", optImage(t)); status != http.StatusNotFound || answer["code"] != "tag_not_found" {
		t.Errorf("unknown tag: %d %v", status, answer)
	}
	spool := h.boundOptSpool(nil)
	if status, answer := h.consumedPost(spool, optImage(t)); status != http.StatusConflict || answer["code"] != "spool_weight_unknown" {
		t.Errorf("no grams_left: %d %v", status, answer)
	}
}

// noAuxImage is vector 01's image with a meta section that names no aux region.
func noAuxImage(t *testing.T) []byte {
	t.Helper()
	image := optImage(t)
	// Vector 01's meta a1 02 18 d2 names the aux region; a1 00 18 04 (main at 4) names none.
	meta := []byte{0xA1, 0x02, 0x18, 0xD2}
	if len(image) < 70 || !bytes.Equal(image[66:70], meta) {
		t.Fatalf("vector 01 changed: bytes 66..70 are not its meta % x", meta)
	}
	copy(image[66:70], []byte{0xA1, 0x00, 0x18, 0x04})
	return image
}

// fullAuxImage is vector 01's image with an aux section that fills its region to the last
// byte, {0: 0, 99: h'00…'}, so a consumed weight of 250 g (18 fa, one byte more than 00) does
// not fit.
func fullAuxImage(t *testing.T) []byte {
	t.Helper()
	image := optImage(t)
	tag, err := openprinttag.Decode(image, nil)
	if err != nil || tag.Regions.Aux == nil {
		t.Fatalf("vector 01: %v %v", tag.Regions, err)
	}
	_, offset, err := openprinttag.Payload(image)
	if err != nil {
		t.Fatal(err)
	}
	at, size := offset+tag.Regions.Aux.Offset, tag.Regions.Aux.Size
	pad := size - 7
	if pad < 24 || pad > 255 {
		t.Fatalf("an aux region of %d bytes", size)
	}
	section := append([]byte{0xA2, 0x00, 0x00, 0x18, 0x63, 0x58, byte(pad)}, make([]byte, pad)...)
	copy(image[at:], section)
	return image
}

func TestTheWritePlanImagesRefuseAsTheRouteNeeds(t *testing.T) {
	// Each image decodes, so the route reaches SetConsumed and maps its error.
	for name, c := range map[string]struct {
		image []byte
		want  error
	}{
		"no aux": {noAuxImage(t), openprinttag.ErrNoAux},
		"full":   {fullAuxImage(t), openprinttag.ErrNoRoom},
	} {
		if _, err := openprinttag.Decode(c.image, nil); err != nil {
			t.Errorf("%s: decode: %v", name, err)
		}
		if _, err := openprinttag.SetConsumed(c.image, 4, 250); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", name, err, c.want)
		}
	}
}

func TestTheWritePlanOfATagWithNoAuxRegionIsRefused(t *testing.T) {
	h := newHarness(t)
	spool := h.boundOptSpool(762.0)
	if status, answer := h.consumedPost(spool, noAuxImage(t)); status != http.StatusUnprocessableEntity || answer["code"] != "no_aux_region" {
		t.Errorf("%d %v", status, answer)
	}
}

func TestTheWritePlanOfAFullAuxRegionIsRefused(t *testing.T) {
	h := newHarness(t)
	spool := h.boundOptSpool(762.0)
	if status, answer := h.consumedPost(spool, fullAuxImage(t)); status != http.StatusUnprocessableEntity || answer["code"] != "aux_full" {
		t.Errorf("%d %v", status, answer)
	}
}
