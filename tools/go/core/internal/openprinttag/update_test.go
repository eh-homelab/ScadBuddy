package openprinttag

import (
	"bytes"
	"encoding/hex"
	"errors"
	"testing"
)

// applyPlan is image with the plan's new blocks written.
func applyPlan(image []byte, p Plan) []byte {
	out := append([]byte{}, image...)
	for _, w := range p.Writes {
		copy(out[w.Block*p.BlockSize:], w.New)
	}
	return out
}

func TestSetConsumedWritesOnlyAuxBlocks(t *testing.T) {
	image := vector(t, "01")
	p, err := SetConsumed(image, 4, 250)
	if err != nil {
		t.Fatal(err)
	}
	// 01_info.yaml: the aux region is at bytes 276 to 310, blocks 69 to 77.
	if p.AuxFirst != 69 || p.AuxLast != 77 || p.Previous != nil {
		t.Errorf("aux %d-%d previous %v", p.AuxFirst, p.AuxLast, p.Previous)
	}
	if len(p.Writes) == 0 {
		t.Fatal("no writes")
	}
	for _, w := range p.Writes {
		if w.Block < p.AuxFirst || w.Block > p.AuxLast {
			t.Errorf("block %d is outside the aux region", w.Block)
		}
		if !bytes.Equal(w.Old, image[w.Block*4:w.Block*4+4]) || bytes.Equal(w.Old, w.New) {
			t.Errorf("block %d old %x new %x", w.Block, w.Old, w.New)
		}
	}
	after := applyPlan(image, p)
	tag, err := Decode(after, nil)
	if err != nil {
		t.Fatal(err)
	}
	if c := tag.ConsumedWeight(); c == nil || *c != 250 {
		t.Errorf("consumed = %v", c)
	}
	before, _ := Decode(image, nil)
	if mustJSON(before.Main) != mustJSON(tag.Main) {
		t.Error("the main section changed")
	}
	if !bytes.Equal(after[:276], image[:276]) {
		t.Error("a byte before the aux region changed")
	}
}

func TestSetConsumedKeepsEveryOtherAuxItem(t *testing.T) {
	image := vector(t, "03")
	p, err := SetConsumed(image, 4, 500)
	if err != nil {
		t.Fatal(err)
	}
	if p.Previous == nil || *p.Previous != 444 {
		t.Errorf("previous = %v", p.Previous)
	}
	payload, offset, _ := Payload(applyPlan(image, p))
	aux := payload[234:]
	// 03_info.yaml's aux bf 00 19 01bc 01 66 "myhome" ff, with 444 now 500 (0x01f4).
	want, _ := hex.DecodeString("bf001901f401666d79686f6d65ff")
	if !bytes.Equal(aux[:len(want)], want) {
		t.Errorf("aux = %x", aux[:len(want)])
	}
	if offset != 42 {
		t.Errorf("offset = %d", offset)
	}
	// Only the block that holds 0x01bc changes.
	if len(p.Writes) != 1 {
		t.Errorf("writes = %d", len(p.Writes))
	}
}

func TestTheSameWeightWritesNothing(t *testing.T) {
	p, err := SetConsumed(vector(t, "03"), 4, 444)
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Writes) != 0 {
		t.Errorf("writes = %v", p.Writes)
	}
}

func TestAShorterValueClearsTheOldTail(t *testing.T) {
	image := vector(t, "03")
	p, err := SetConsumed(image, 4, 5)
	if err != nil {
		t.Fatal(err)
	}
	payload, _, _ := Payload(applyPlan(image, p))
	aux := payload[234:]
	got, n, err := read(aux, 0, new(int))
	if err != nil || got.kind != kindMap || n != 12 {
		t.Fatalf("aux %x: %v %d", aux[:16], err, n)
	}
	// The two bytes the section no longer holds are zero.
	if !bytes.Equal(aux[12:14], []byte{0, 0}) {
		t.Errorf("tail = %x", aux[12:14])
	}
}

func TestADefiniteMapWithNoWeightGainsIt(t *testing.T) {
	// Vector 01's aux is a0, an empty definite map: it becomes a1 00 18 fa.
	image := vector(t, "01")
	p, err := SetConsumed(image, 4, 250)
	if err != nil {
		t.Fatal(err)
	}
	after := applyPlan(image, p)
	if got := hex.EncodeToString(after[276:280]); got != "a10018fa" {
		t.Errorf("aux = %s", got)
	}
}

func TestSetConsumedRefuses(t *testing.T) {
	image := vector(t, "01")
	if _, err := SetConsumed(image, 5, 1); err == nil {
		t.Error("a block size that does not divide the image was taken")
	}
	if _, err := SetConsumed(image, 4, -1); err == nil {
		t.Error("a negative weight was taken")
	}
	noAux := append([]byte{}, image...)
	// Meta a1 02 18 d2 names the aux region; a1 00 18 04 (main at 4) names none.
	copy(noAux[66:70], []byte{0xA1, 0x00, 0x18, 0x04})
	if _, err := SetConsumed(noAux, 4, 1); !errors.Is(err, ErrNoAux) {
		t.Errorf("no aux: %v", err)
	}
	broken := append([]byte{}, image...)
	broken[276] = 0xFF
	if _, err := SetConsumed(broken, 4, 1); !errors.Is(err, ErrAuxUnreadable) {
		t.Errorf("broken aux: %v", err)
	}
}

func TestAWeightThatDoesNotFitIsRefused(t *testing.T) {
	// A 4-byte aux region holding a1 00 18 fa: a 5-byte weight does not fit.
	main := []byte{0xA1, 0x08, 0x00}
	payload := payloadOf(main, []byte{0xA1, 0x00, 0x18, 0xFA}, 4)
	if _, err := plan(payload, 0, len(payload), 1, 70000); !errors.Is(err, ErrNoRoom) {
		t.Errorf("err = %v", err)
	}
}
