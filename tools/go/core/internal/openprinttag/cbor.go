package openprinttag

import (
	"encoding/binary"
	"errors"
	"math"
)

// The CBOR reader (RFC 8949, https://www.rfc-editor.org/rfc/rfc8949) of a tag's sections. It
// reads every major type, definite and indefinite lengths, and half, single and double floats.
// A tag is untrusted, so the reader is bounded: maxDepth levels of nesting and maxItems items
// per section.

const (
	maxDepth = 8
	maxItems = 1024
)

var errCBOR = errors.New("the data is not well-formed CBOR")

type kind uint8

const (
	kindUint kind = iota
	kindNeg
	kindBytes
	kindText
	kindArray
	kindMap
	kindTag
	kindSimple
	kindFloat
)

// item is one CBOR data item. raw is its whole encoding, so an update can copy an item it does
// not change byte for byte.
type item struct {
	kind kind
	// u is an unsigned value, a negative value's argument (the value is -1-u), a tag's
	// number or a simple value.
	u          uint64
	f          float64
	b          []byte
	items      []item
	pairs      []pair
	indefinite bool
	raw        []byte
}

type pair struct{ key, value item }

// head reads an item's initial byte and argument: its major type, its argument, the bytes the
// head takes, and whether the argument is the indefinite marker (31).
func head(b []byte) (major byte, arg uint64, n int, indefinite bool, err error) {
	if len(b) == 0 {
		return 0, 0, 0, false, errCBOR
	}
	major, info := b[0]>>5, b[0]&0x1F
	switch {
	case info < 24:
		return major, uint64(info), 1, false, nil
	case info == 24 && len(b) >= 2:
		return major, uint64(b[1]), 2, false, nil
	case info == 25 && len(b) >= 3:
		return major, uint64(binary.BigEndian.Uint16(b[1:])), 3, false, nil
	case info == 26 && len(b) >= 5:
		return major, uint64(binary.BigEndian.Uint32(b[1:])), 5, false, nil
	case info == 27 && len(b) >= 9:
		return major, binary.BigEndian.Uint64(b[1:]), 9, false, nil
	case info == 31 && major >= 2 && major <= 5:
		return major, 0, 1, true, nil
	}
	return 0, 0, 0, false, errCBOR
}

// read reads one item from the start of b and answers it and its length. count is the items
// read so far in the section.
func read(b []byte, depth int, count *int) (item, int, error) {
	if depth > maxDepth {
		return item{}, 0, errors.New("the CBOR nests too deep")
	}
	if *count++; *count > maxItems {
		return item{}, 0, errors.New("the CBOR has too many items")
	}
	major, arg, n, indefinite, err := head(b)
	if err != nil {
		return item{}, 0, err
	}
	it := item{indefinite: indefinite}
	switch major {
	case 0:
		it.kind, it.u = kindUint, arg
	case 1:
		it.kind, it.u = kindNeg, arg
	case 2, 3:
		it.kind = kindBytes
		if major == 3 {
			it.kind = kindText
		}
		if indefinite {
			// Definite chunks of the same major type, then the break.
			for {
				if n >= len(b) {
					return item{}, 0, errCBOR
				}
				if b[n] == 0xFF {
					n++
					break
				}
				m, clen, hn, ind, err := head(b[n:])
				if err != nil || m != major || ind || clen > uint64(len(b)-n-hn) {
					return item{}, 0, errCBOR
				}
				it.b = append(it.b, b[n+hn:n+hn+int(clen)]...)
				n += hn + int(clen)
			}
		} else {
			if arg > uint64(len(b)-n) {
				return item{}, 0, errCBOR
			}
			it.b = b[n : n+int(arg)]
			n += int(arg)
		}
	case 4, 5:
		it.kind = kindArray
		if major == 5 {
			it.kind = kindMap
		}
		for i := uint64(0); indefinite || i < arg; i++ {
			if n >= len(b) {
				return item{}, 0, errCBOR
			}
			if indefinite && b[n] == 0xFF {
				n++
				break
			}
			first, fn, err := read(b[n:], depth+1, count)
			if err != nil {
				return item{}, 0, err
			}
			n += fn
			if major == 4 {
				it.items = append(it.items, first)
				continue
			}
			second, sn, err := read(b[n:], depth+1, count)
			if err != nil {
				return item{}, 0, err
			}
			n += sn
			it.pairs = append(it.pairs, pair{first, second})
		}
	case 6:
		content, cn, err := read(b[n:], depth+1, count)
		if err != nil {
			return item{}, 0, err
		}
		it.kind, it.u, it.items = kindTag, arg, []item{content}
		n += cn
	case 7:
		switch info := b[0] & 0x1F; {
		case info == 25:
			it.kind, it.f = kindFloat, half(uint16(arg))
		case info == 26:
			it.kind, it.f = kindFloat, float64(math.Float32frombits(uint32(arg)))
		case info == 27:
			it.kind, it.f = kindFloat, math.Float64frombits(arg)
		default:
			it.kind, it.u = kindSimple, arg
		}
	}
	it.raw = b[:n]
	return it, n, nil
}

// half is an IEEE 754 half-precision float (RFC 8949 Appendix D).
func half(h uint16) float64 {
	exp, mant := int(h>>10)&0x1F, float64(h&0x3FF)
	var v float64
	switch exp {
	case 0:
		v = math.Ldexp(mant, -24)
	case 31:
		if mant == 0 {
			v = math.Inf(1)
		} else {
			v = math.NaN()
		}
	default:
		v = math.Ldexp(mant+1024, exp-25)
	}
	if h&0x8000 != 0 {
		return -v
	}
	return v
}

// integer is an integer item's value, when it is an integer of at most 2^53 in size (a JSON
// number holds it exactly).
func (it item) integer() (int64, bool) {
	const limit = 1 << 53
	switch it.kind {
	case kindUint:
		if it.u <= limit {
			return int64(it.u), true
		}
	case kindNeg:
		if it.u < limit {
			return -1 - int64(it.u), true
		}
	}
	return 0, false
}

// number is a number item's value: an integer or a finite float.
func (it item) number() (float64, bool) {
	if v, ok := it.integer(); ok {
		return float64(v), true
	}
	if it.kind == kindFloat && !math.IsNaN(it.f) && !math.IsInf(it.f, 0) {
		return it.f, true
	}
	return 0, false
}

// appendUint appends an unsigned integer's encoding in its shortest form.
func appendUint(b []byte, major byte, v uint64) []byte {
	m := major << 5
	switch {
	case v < 24:
		return append(b, m|byte(v))
	case v <= math.MaxUint8:
		return append(b, m|24, byte(v))
	case v <= math.MaxUint16:
		return binary.BigEndian.AppendUint16(append(b, m|25), uint16(v))
	case v <= math.MaxUint32:
		return binary.BigEndian.AppendUint32(append(b, m|26), uint32(v))
	}
	return binary.BigEndian.AppendUint64(append(b, m|27), v)
}
