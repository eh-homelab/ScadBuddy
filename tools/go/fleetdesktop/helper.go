package desktop

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// The messages between this server and helper/deskview.c, one description for both. Each is a
// type byte, the length of its body as a big-endian uint32, and the body. Numbers in a body are
// big-endian.
//
// To the helper, on its stdin:
//
//	C  the desktop: name\0value\0 pairs (protocol, host, port, username, domain, password,
//	   certificate, width, height), once and first
//	P  the pointer: x uint16, y uint16, the pressed buttons as VNC counts them
//	K  a key: its kind, 1 for down or 0 for up, its code uint32
//	F  one frame, please: the JPEG quality, the most pixels wide uint16 (0: as it is). It comes
//	   once the picture differs from the last frame sent
//	V  1 while somebody watches, else 0
//
// From the helper, on its stdout:
//
//	S  the desktop is open: width uint16, height uint16, 1 when it takes Unicode input, then its
//	   certificate's SHA-256 in hex ("" for none)
//	J  a frame: the desktop's width uint16 and height uint16, then a JPEG, which may be smaller
//	H  the SHA-256 of a certificate that is not the one asked for; an E follows
//	E  the desktop did not open, or ended: a Reason. The helper then exits
const (
	toConfig, toPointer, toKey, toFrame, toVisible = 'C', 'P', 'K', 'F', 'V'
	fromOpen, fromFrame, fromCertificate, fromEnd  = 'S', 'J', 'H', 'E'
)

// The kinds of a key's code: a VNC keysym, a PC scancode (0x100 added for an extended key), or a
// Unicode character.
const (
	keysym   = 'k'
	scancode = 's'
	unicode  = 'u'
)

// maxFrame is the largest message a helper may send: a JPEG of 8192 by 4096 at the best quality
// is under it.
const maxFrame = 64 << 20

var errHelper = errors.New("the desktop's client sent a broken message")

func writeMessage(w io.Writer, kind byte, body []byte) error {
	b := make([]byte, 5, 5+len(body))
	b[0] = kind
	binary.BigEndian.PutUint32(b[1:], uint32(len(body)))
	_, err := w.Write(append(b, body...))
	return err
}

func readMessage(r io.Reader) (byte, []byte, error) {
	var head [5]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(head[1:])
	if n > maxFrame {
		return 0, nil, fmt.Errorf("%w: %d bytes", errHelper, n)
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(r, body); err != nil {
		return 0, nil, err
	}
	return head[0], body, nil
}

// configBody is C's body.
func configBody(o Open) []byte {
	var b []byte
	for _, kv := range [][2]string{
		{"protocol", string(o.Protocol)}, {"host", o.Host}, {"port", fmt.Sprint(o.Port)},
		{"username", o.Username}, {"domain", o.Domain}, {"password", o.Password},
		{"certificate", o.Certificate}, {"width", fmt.Sprint(o.Width)}, {"height", fmt.Sprint(o.Height)},
	} {
		b = append(append(append(append(b, kv[0]...), 0), kv[1]...), 0)
	}
	return b
}

func pointerBody(x, y int, buttons byte) []byte {
	b := binary.BigEndian.AppendUint16(nil, uint16(x))
	return append(binary.BigEndian.AppendUint16(b, uint16(y)), buttons)
}

func keyBody(k stroke) []byte {
	b := []byte{k.kind, 0}
	if k.down {
		b[1] = 1
	}
	return binary.BigEndian.AppendUint32(b, k.code)
}
