package mjpeg

import (
	"bytes"
	"errors"
	"image"
	"image/jpeg"
	"io"
	"testing"
)

// testJPEG is a real JPEG of a w x h image of one shade.
func testJPEG(t testing.TB, w, h int, shade uint8) []byte {
	t.Helper()
	return encodeJPEG(w, h, shade)
}

func encodeJPEG(w, h int, shade uint8) []byte {
	img := image.NewGray(image.Rect(0, 0, w, h))
	for i := range img.Pix {
		img.Pix[i] = shade ^ uint8(i)
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 70}); err != nil {
		panic(err)
	}
	return buf.Bytes()
}

// withSegment puts an APP1 segment whose data holds 0xFFD9 and 0xFFD8 after the SOI: a
// marker inside a segment must not end the frame.
func withSegment(frame []byte) []byte {
	data := []byte{0xFF, 0xD9, 0xFF, 0xD8, 0x00, 0xFF}
	segment := append([]byte{0xFF, 0xE1, 0x00, byte(len(data) + 2)}, data...)
	out := append([]byte{}, frame[:2]...)
	out = append(out, segment...)
	return append(out, frame[2:]...)
}

func TestFrameReaderSplitsAStreamIntoItsFrames(t *testing.T) {
	frames := [][]byte{testJPEG(t, 64, 48, 1), withSegment(testJPEG(t, 32, 32, 9)), testJPEG(t, 640, 412, 200)}
	var stream bytes.Buffer
	stream.WriteString("junk before the first frame \xff\x00")
	for _, f := range frames {
		stream.Write(f)
	}
	r := NewFrameReader(&stream)
	for i, want := range frames {
		got, err := r.Next()
		if err != nil {
			t.Fatalf("frame %d: %v", i, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("frame %d: %d bytes, want %d", i, len(got), len(want))
		}
		if _, err := jpeg.DecodeConfig(bytes.NewReader(got)); err != nil {
			t.Fatalf("frame %d does not decode: %v", i, err)
		}
	}
	if _, err := r.Next(); !errors.Is(err, io.EOF) {
		t.Fatalf("after the last frame: %v, want EOF", err)
	}
}

func TestFrameReaderReportsACutFrame(t *testing.T) {
	frame := testJPEG(t, 64, 48, 1)
	r := NewFrameReader(bytes.NewReader(frame[:len(frame)/2]))
	if _, err := r.Next(); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("got %v, want ErrUnexpectedEOF", err)
	}
}

func TestFrameReaderRefusesBrokenMarkers(t *testing.T) {
	for name, stream := range map[string][]byte{
		"a byte where a marker goes": {0xFF, 0xD8, 0x12, 0x34},
		"a second SOI":               {0xFF, 0xD8, 0xFF, 0xD8},
		"a length under two":         {0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x01},
	} {
		if _, err := NewFrameReader(bytes.NewReader(stream)).Next(); !errors.Is(err, ErrNotJPEG) {
			t.Errorf("%s: got %v, want ErrNotJPEG", name, err)
		}
	}
}

func TestFrameReaderStopsAtMaxFrame(t *testing.T) {
	// A scan that never ends.
	head := testJPEG(t, 8, 8, 1)
	at := bytes.Index(head, []byte{0xFF, 0xDA})
	size := int(head[at+2])<<8 | int(head[at+3])
	stream := io.MultiReader(bytes.NewReader(head[:at+2+size]), endless{})
	if _, err := NewFrameReader(stream).Next(); !errors.Is(err, ErrNotJPEG) {
		t.Fatalf("got %v, want ErrNotJPEG", err)
	}
}

type endless struct{}

func (endless) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 0x55
	}
	return len(p), nil
}
