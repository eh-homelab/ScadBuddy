package openprinttag

import (
	"bytes"
	"errors"
)

var (
	// ErrNoAux is a tag with no aux region: there is nowhere to write consumed_weight.
	ErrNoAux = errors.New("the tag has no aux region")
	// ErrAuxUnreadable is an aux section that is no CBOR map. ScadBuddy does not wipe it.
	ErrAuxUnreadable = errors.New("the tag's aux section is no CBOR map")
	// ErrNoRoom is a new aux section larger than its region.
	ErrNoRoom = errors.New("the new aux section does not fit its region")
)

// BlockWrite is one block to write: its index, what it holds now and what it will hold.
type BlockWrite struct {
	Block    int
	Old, New []byte
}

// Plan is the write of a new consumed_weight: the blocks that change, all inside the aux
// region's blocks AuxFirst to AuxLast. Previous is the consumed_weight the tag held, nil for
// none.
type Plan struct {
	BlockSize         int
	AuxFirst, AuxLast int
	Previous          *float64
	Writes            []BlockWrite
}

// SetConsumed plans the write of consumed_weight = grams to the tag whose whole memory is
// image, in blocks of blockSize bytes. It follows nfc_technical_details.md §3.2: only the aux
// section changes, every other item of it is kept byte for byte (unknown keys too), the map
// keeps its definite or indefinite form, and only the blocks that differ are written.
func SetConsumed(image []byte, blockSize int, grams int64) (Plan, error) {
	if blockSize <= 0 || len(image)%blockSize != 0 {
		return Plan{}, errors.New("the image is not a whole number of blocks")
	}
	if grams < 0 {
		return Plan{}, errors.New("a consumed weight is not negative")
	}
	payload, offset, err := Payload(image)
	if err != nil {
		return Plan{}, err
	}
	return plan(image, offset, len(payload), blockSize, grams)
}

// plan is SetConsumed of the payload at image[offset:offset+length].
func plan(image []byte, offset, length, blockSize int, grams int64) (Plan, error) {
	payload := image[offset : offset+length]
	regions, _, _, err := regionsOf(payload)
	if err != nil {
		return Plan{}, err
	}
	if regions.Aux == nil {
		return Plan{}, ErrNoAux
	}
	at := offset + regions.Aux.Offset
	region := image[at : at+regions.Aux.Size]
	var count int
	aux, used, err := read(region, 0, &count)
	if err != nil || aux.kind != kindMap {
		return Plan{}, ErrAuxUnreadable
	}
	out := Plan{BlockSize: blockSize, AuxFirst: at / blockSize, AuxLast: (at + len(region) - 1) / blockSize}
	value := appendUint(nil, 0, uint64(grams))
	var body []byte
	found := false
	for _, p := range aux.pairs {
		body = append(body, p.key.raw...)
		if !found && p.key.kind == kindUint && p.key.u == consumedKey {
			found = true
			if n, ok := p.value.number(); ok {
				out.Previous = &n
			}
			body = append(body, value...)
			continue
		}
		body = append(body, p.value.raw...)
	}
	if !found {
		// Key 0 goes first, where a canonical map keeps it.
		body = append(append(appendUint(nil, 0, consumedKey), value...), body...)
	}
	var section []byte
	if aux.indefinite {
		section = append(append([]byte{0xBF}, body...), 0xFF)
	} else {
		n := len(aux.pairs)
		if !found {
			n++
		}
		section = append(appendUint(nil, 5, uint64(n)), body...)
	}
	if len(section) > len(region) {
		return Plan{}, ErrNoRoom
	}
	next := append([]byte{}, region...)
	copy(next, section)
	// The bytes the old section held past the new one's end are cleared; past that, the
	// region is left as it is (readers ignore it, nfc_data_format.md §2).
	for i := len(section); i < used; i++ {
		next[i] = 0
	}
	after := append([]byte{}, image...)
	copy(after[at:], next)
	for b := out.AuxFirst; b <= out.AuxLast; b++ {
		old, now := image[b*blockSize:(b+1)*blockSize], after[b*blockSize:(b+1)*blockSize]
		if !bytes.Equal(old, now) {
			out.Writes = append(out.Writes, BlockWrite{Block: b, Old: append([]byte{}, old...), New: append([]byte{}, now...)})
		}
	}
	return out, nil
}
