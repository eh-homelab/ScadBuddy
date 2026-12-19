package mjpeg

import (
	"bufio"
	"errors"
	"io"
)

// MaxFrame is the largest JPEG a FrameReader returns. A 640-wide frame at the transcoder's
// quality is tens of KiB; a frame past this is a broken stream.
const MaxFrame = 4 << 20

// ErrNotJPEG is a stream whose bytes do not split into JPEG frames.
var ErrNotJPEG = errors.New("the transcoder's output is not a JPEG stream")

// FrameReader splits a stream of JPEG files (ffmpeg's image2pipe of mjpeg) into whole
// frames. It walks the markers by their lengths (ITU-T T.81 B.1.1.4) up to each scan, and in
// the scan's entropy-coded data takes 0xFF00 and RST0 to RST7 as data, so a 0xFFD9 inside a
// table or a stuffed byte never ends a frame early.
type FrameReader struct {
	r *bufio.Reader
}

// NewFrameReader reads frames from r.
func NewFrameReader(r io.Reader) *FrameReader {
	return &FrameReader{r: bufio.NewReaderSize(r, 64<<10)}
}

// Next is the next frame, from its SOI to its EOI. Bytes before an SOI are skipped, at most
// MaxFrame of them. io.EOF only at a frame's boundary; a stream cut inside a frame is
// io.ErrUnexpectedEOF.
func (f *FrameReader) Next() ([]byte, error) {
	if err := f.toStart(); err != nil {
		return nil, err
	}
	out := []byte{0xFF, 0xD8}
	marker, err := f.marker()
	for {
		if err != nil {
			return nil, unexpected(err)
		}
		out = append(out, 0xFF, marker)
		switch {
		case marker == 0xD9:
			return out, nil
		case marker == 0x00 || marker == 0xD8:
			return nil, ErrNotJPEG
		case marker == 0x01 || marker >= 0xD0 && marker <= 0xD7:
			marker, err = f.marker()
			continue
		}
		if out, err = f.segment(out); err != nil {
			return nil, err
		}
		if marker == 0xDA {
			out, marker, err = f.scan(out)
		} else {
			marker, err = f.marker()
		}
	}
}

// toStart reads up to and through the next SOI.
func (f *FrameReader) toStart() error {
	for skipped := 0; ; skipped++ {
		if skipped > MaxFrame {
			return ErrNotJPEG
		}
		b, err := f.r.ReadByte()
		if err != nil {
			return err
		}
		if b != 0xFF {
			continue
		}
		next, err := f.r.Peek(1)
		if err != nil {
			return unexpected(err)
		}
		if next[0] == 0xD8 {
			_, _ = f.r.ReadByte()
			return nil
		}
	}
}

// marker reads a marker's 0xFF, any fill bytes, and its code.
func (f *FrameReader) marker() (byte, error) {
	b, err := f.r.ReadByte()
	if err != nil {
		return 0, err
	}
	if b != 0xFF {
		return 0, ErrNotJPEG
	}
	for b == 0xFF {
		if b, err = f.r.ReadByte(); err != nil {
			return 0, err
		}
	}
	return b, nil
}

// segment appends a marker segment: its two length bytes and the rest it counts.
func (f *FrameReader) segment(out []byte) ([]byte, error) {
	var size [2]byte
	if _, err := io.ReadFull(f.r, size[:]); err != nil {
		return nil, unexpected(err)
	}
	n := int(size[0])<<8 | int(size[1])
	if n < 2 || len(out)+n > MaxFrame {
		return nil, ErrNotJPEG
	}
	out = append(out, size[:]...)
	start := len(out)
	out = append(out, make([]byte, n-2)...)
	if _, err := io.ReadFull(f.r, out[start:]); err != nil {
		return nil, unexpected(err)
	}
	return out, nil
}

// scan appends a scan's entropy-coded data and answers the marker that ends it.
func (f *FrameReader) scan(out []byte) ([]byte, byte, error) {
	for {
		if len(out) >= MaxFrame {
			return nil, 0, ErrNotJPEG
		}
		b, err := f.r.ReadByte()
		if err != nil {
			return nil, 0, err
		}
		if b != 0xFF {
			out = append(out, b)
			continue
		}
		next, err := f.r.ReadByte()
		for err == nil && next == 0xFF {
			next, err = f.r.ReadByte()
		}
		if err != nil {
			return nil, 0, err
		}
		if next == 0x00 || next >= 0xD0 && next <= 0xD7 {
			out = append(out, 0xFF, next)
			continue
		}
		return out, next, nil
	}
}

func unexpected(err error) error {
	if errors.Is(err, io.EOF) {
		return io.ErrUnexpectedEOF
	}
	return err
}
