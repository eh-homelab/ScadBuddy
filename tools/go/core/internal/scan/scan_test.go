package scan

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/makiuchi-d/gozxing"
	"github.com/makiuchi-d/gozxing/datamatrix"
	"github.com/makiuchi-d/gozxing/oned"
	"github.com/makiuchi-d/gozxing/qrcode"
	"golang.org/x/image/draw"
	"golang.org/x/image/math/f64"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/devices"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// The fixture photos, made here from the codes the labels print.

// qr is text's QR code, side pixels square, black on white with its quiet zone.
func qr(t *testing.T, text string, side int) image.Image {
	t.Helper()
	m, err := qrcode.NewQRCodeWriter().Encode(text, gozxing.BarcodeFormat_QR_CODE, side, side, nil)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func ean13(t *testing.T, digits string) image.Image {
	t.Helper()
	m, err := oned.NewEAN13Writer().Encode(digits, gozxing.BarcodeFormat_EAN_13, 400, 160, nil)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func dataMatrix(t *testing.T, text string) image.Image {
	t.Helper()
	m, err := datamatrix.NewDataMatrixWriter().Encode(text, gozxing.BarcodeFormat_DATA_MATRIX, 200, 200, nil)
	if err != nil {
		t.Fatal(err)
	}
	// The writer draws no quiet zone; a printed label has one.
	label := image.NewGray(image.Rect(0, 0, 260, 260))
	draw.Draw(label, label.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(label, image.Rect(30, 30, 230, 230), m, image.Point{}, draw.Src)
	return label
}

// snapshot puts code on a w x h canvas, a shelf's grey shading with a camera's grain, turned
// by degrees about its centre, as a phone's photo of a label would hold it. (A grain as
// strong as a bar's contrast reads as a barcode now and then, as it would on any reader.)
func snapshot(code image.Image, w, h int, degrees float64) *image.RGBA {
	canvas := image.NewRGBA(image.Rect(0, 0, w, h))
	rng := rand.New(rand.NewPCG(1, 2))
	for y := range h {
		for x := range w {
			v := uint8(100 + 60*x/w + rng.IntN(8))
			canvas.Set(x, y, color.RGBA{v, v, v + 10, 255})
		}
	}
	b := code.Bounds()
	rad := degrees * math.Pi / 180
	cos, sin := math.Cos(rad), math.Sin(rad)
	cx, cy := float64(w)/2, float64(h)/2
	sx, sy := float64(b.Dx())/2, float64(b.Dy())/2
	// dst = R·(src − s) + c
	m := f64.Aff3{cos, -sin, cx - cos*sx + sin*sy, sin, cos, cy - sin*sx - cos*sy}
	draw.BiLinear.Transform(canvas, m, code, b, draw.Over, nil)
	return canvas
}

func encodeJPEG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func encodePNG(t *testing.T, img image.Image) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// bombPNG is a PNG whose header claims w x h pixels and holds no pixels: a decompression
// bomb's shape, refused from its header alone.
func bombPNG(w, h uint32) []byte {
	var buf bytes.Buffer
	buf.WriteString("\x89PNG\r\n\x1a\n")
	chunk := func(kind string, data []byte) {
		_ = binary.Write(&buf, binary.BigEndian, uint32(len(data)))
		buf.WriteString(kind)
		buf.Write(data)
		_ = binary.Write(&buf, binary.BigEndian, crc32.ChecksumIEEE(append([]byte(kind), data...)))
	}
	header := make([]byte, 13)
	binary.BigEndian.PutUint32(header[0:], w)
	binary.BigEndian.PutUint32(header[4:], h)
	header[8], header[9] = 8, 0 // 8-bit greyscale
	chunk("IHDR", header)
	chunk("IEND", nil)
	return buf.Bytes()
}

// heic is the start of a HEIC file: its ftyp box.
var heic = append([]byte{0, 0, 0, 24}, []byte("ftypheic\x00\x00\x00\x00mif1heic")...)

// The decode alone, no database.

func TestTheDecoderReadsEachCodeTheLabelsAndBoxesCarry(t *testing.T) {
	ctx := context.Background()
	spool := "scadbuddy:spool:0b7f6a3e-2c1d-4e5f-8a9b-0c1d2e3f4a5b"
	cases := []struct {
		name string
		body []byte
		want []Code
	}{
		{"a spool label", encodePNG(t, qr(t, spool, 300)), []Code{{"qr_code", spool}}},
		{"a place label", encodePNG(t, qr(t, "https://scadbuddy.example/x/L-12", 300)),
			[]Code{{"qr_code", "https://scadbuddy.example/x/L-12"}}},
		{"a box's EAN-13", encodeJPEG(t, snapshot(ean13(t, "4006381333931"), 900, 600, 0)),
			[]Code{{"ean_13", "4006381333931"}}},
		{"an EAN-13 turned 90°", encodeJPEG(t, snapshot(ean13(t, "4006381333931"), 700, 900, 90)),
			[]Code{{"ean_13", "4006381333931"}}},
		{"a Data Matrix", encodePNG(t, snapshot(dataMatrix(t, "S-142"), 500, 500, 0)),
			[]Code{{"data_matrix", "S-142"}}},
		{"a photo-like label turned 30°", encodeJPEG(t, snapshot(qr(t, spool, 360), 1600, 1200, 30)),
			[]Code{{"qr_code", spool}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, got, failure := decode(ctx, c.body)
			if failure != "" || len(got) != len(c.want) {
				t.Fatalf("got %v (%q), want %v", got, failure, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Errorf("code %d: %v, want %v", i, got[i], c.want[i])
				}
			}
		})
	}
}

func TestTwoQRCodesInOnePhotoAreBothRead(t *testing.T) {
	canvas := snapshot(qr(t, "S-1", 1), 1400, 700, 0)
	for i, text := range []string{"S-7", "L-3"} {
		draw.Copy(canvas, image.Pt(100+i*700, 150), qr(t, text, 400), image.Rect(0, 0, 400, 400), draw.Src, nil)
	}
	_, got, failure := decode(context.Background(), encodePNG(t, canvas))
	if failure != "" || len(got) != 2 {
		t.Fatalf("got %v (%q)", got, failure)
	}
	texts := map[string]bool{got[0].Text: true, got[1].Text: true}
	if !texts["S-7"] || !texts["L-3"] {
		t.Errorf("got %v", got)
	}
}

// A strong grain passes an EAN's or a UPC's check digit on some row; a 1D result counts
// only when a row beside it reads the same.
func TestAPhotosGrainReadsAsNoBarcode(t *testing.T) {
	canvas := image.NewRGBA(image.Rect(0, 0, 900, 700))
	rng := rand.New(rand.NewPCG(1, 2))
	for y := range 700 {
		for x := range 900 {
			v := uint8(110 + rng.IntN(40))
			canvas.Set(x, y, color.RGBA{v, v, v + 10, 255})
		}
	}
	draw.Copy(canvas, image.Pt(100, 150), qr(t, "S-7", 400), image.Rect(0, 0, 400, 400), draw.Src, nil)
	_, got, _ := decode(context.Background(), encodePNG(t, canvas))
	if len(got) != 1 || got[0].Text != "S-7" {
		t.Errorf("got %v", got)
	}
}

func TestAPhotoWithNoCodeReadsNone(t *testing.T) {
	p, got, failure := decode(context.Background(), encodeJPEG(t, snapshot(image.NewGray(image.Rect(0, 0, 1, 1)), 800, 600, 0)))
	if failure != "" || len(got) != 0 || p.MediaType != "image/jpeg" || p.Width != 800 {
		t.Errorf("got %v %q %+v", got, failure, p)
	}
}

func TestAnOversizedPhotoIsRefusedFromItsHeader(t *testing.T) {
	for _, size := range [][2]uint32{{6000, 4001}, {12_001, 10}, {50_000, 50_000}} {
		p, got, failure := decode(context.Background(), bombPNG(size[0], size[1]))
		if failure != errTooLarge || got != nil || p.MediaType != "image/png" {
			t.Errorf("%v: %v %q %+v", size, got, failure, p)
		}
	}
}

func TestHEICAndOtherBytesAreNotReadAsPhotos(t *testing.T) {
	if _, err := sniff(heic); err != errHEIC {
		t.Errorf("HEIC: %v", err)
	}
	if _, err := sniff([]byte("GIF89a not a photo")); err != errNotImage {
		t.Errorf("other: %v", err)
	}
	if _, _, failure := decode(context.Background(), heic); failure != errUnreadable {
		t.Errorf("a stored HEIC decodes to %q", failure)
	}
}

func TestATextIsKeptBoundedAndValid(t *testing.T) {
	if got := clean("a\x00b\xffc"); got != "ab�c" {
		t.Errorf("%q", got)
	}
	long := strings.Repeat("é", maxText) // 2 bytes each
	if got := clean(long); len(got) > maxText || !strings.HasPrefix(long, got) || len(got) != maxText {
		t.Errorf("%d bytes", len(got))
	}
}

func TestATypedCodeParsesAsPythonsDoes(t *testing.T) {
	for text, want := range map[string]string{
		"L-12": "L12", " s142 ": "S142", "l-0": "", "L-2147483648": "", "L-12345678901": "", "LL-1": "", "": "",
	} {
		prefix, number, ok := codes.ParseCode(text)
		got := ""
		if ok {
			got = prefix + jsonInt(number)
		}
		if got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
}

func jsonInt(n int) string { return strconv.Itoa(n) }

// The routes, on a real database and a fake store.

// store is an S3 that keeps what is PUT and answers it to a GET; every request must be
// presigned.
type store struct {
	mu      sync.Mutex
	objects map[string][]byte
}

func (s *store) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.URL.Query().Get("X-Amz-Signature") == "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	switch r.Method {
	case http.MethodPut:
		body, _ := io.ReadAll(r.Body)
		s.objects[r.URL.Path] = body
	case http.MethodGet:
		body, ok := s.objects[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write(body)
	}
}

type harness struct {
	who   auth.Caller
	env   map[string]string
	t     *testing.T
	pool  *pgxpool.Pool
	scans *Scans
	api   string
	store *store
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	pool := testdb.New(t)
	s3 := &store{objects: map[string][]byte{}}
	server := httptest.NewServer(s3)
	t.Cleanup(server.Close)
	env := map[string]string{
		"SCADBUDDY_STORE_BACKEND":              "s3",
		"SCADBUDDY_STORE_S3_ENDPOINT":          server.URL,
		"SCADBUDDY_STORE_S3_BUCKET":            "sb-test",
		"SCADBUDDY_STORE_S3_PREFIX":            "t",
		"SCADBUDDY_STORE_S3_ACCESS_KEY_ID":     "testing",
		"SCADBUDDY_STORE_S3_SECRET_ACCESS_KEY": "testing",
	}
	key := make([]byte, 32)
	blobs := &blobstore.Blobs{Pool: pool, Keys: &seal.Keys{Current: seal.NewKEK(key)},
		LookupEnv: func(name string) (string, bool) { v, ok := env[name]; return v, ok },
		HTTP:      server.Client(), Stream: server.Client(), Now: time.Now}
	scans := New(pool, blobs)
	mux := http.NewServeMux()
	h := &harness{t: t, pool: pool, scans: scans, store: s3, env: env,
		who: auth.Caller{Kind: auth.KindPerson, Principal: "user:test#ada", SessionKind: "login"}}
	for _, p := range scans.Public() {
		handler := p.Handler
		mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			handler.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), h.who)))
		}))
	}
	api := httptest.NewServer(mux)
	t.Cleanup(api.Close)
	h.api = api.URL
	return h
}

func (h *harness) send(method, path, mediaType string, body []byte) (int, []byte, http.Header) {
	h.t.Helper()
	req, _ := http.NewRequest(method, h.api+path, bytes.NewReader(body))
	req.Header.Set("Content-Type", mediaType)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	defer res.Body.Close()
	out, _ := io.ReadAll(res.Body)
	return res.StatusCode, out, res.Header
}

func (h *harness) json(method, path string, body any) (int, map[string]any) {
	h.t.Helper()
	raw, _ := json.Marshal(body)
	if body == nil {
		raw = nil
	}
	status, out, _ := h.send(method, path, "application/json", raw)
	var v map[string]any
	_ = json.Unmarshal(out, &v)
	return status, v
}

// begin asks for an upload of body declared as mediaType.
func (h *harness) begin(body []byte, mediaType string) (int, map[string]any) {
	h.t.Helper()
	sum := sha256.Sum256(body)
	return h.json("POST", "/api/v1/scan/uploads",
		map[string]any{"size": len(body), "sha256": hex.EncodeToString(sum[:]), "media_type": mediaType})
}

// put sends body to the upload's presigned URL with the headers it names, as the page does.
func (h *harness) put(upload map[string]any, body []byte) {
	h.t.Helper()
	req, _ := http.NewRequest("PUT", upload["url"].(string), bytes.NewReader(body))
	for name, value := range upload["headers"].(map[string]any) {
		req.Header.Set(name, value.(string))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		h.t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != 200 {
		h.t.Fatalf("put: %d", res.StatusCode)
	}
}

// commit commits the upload.
func (h *harness) commit(upload map[string]any) (int, map[string]any) {
	h.t.Helper()
	return h.json("POST", "/api/v1/scan/uploads/"+url.PathEscape(upload["upload_id"].(string))+"/commit", nil)
}

// upload stores body as the page does: begin, PUT, commit.
func (h *harness) upload(body []byte) map[string]any {
	h.t.Helper()
	status, upload := h.begin(body, "image/jpeg")
	if status != 200 {
		h.t.Fatalf("begin: %d %v", status, upload)
	}
	h.put(upload, body)
	status, v := h.commit(upload)
	if status != 200 {
		h.t.Fatalf("commit: %d %v", status, v)
	}
	return v
}

func (h *harness) spool() (id string, number int) {
	h.t.Helper()
	err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_spools (material_id)
		SELECT id FROM filament_materials WHERE name = 'PLA' RETURNING id::text, number`).Scan(&id, &number)
	if err != nil {
		h.t.Fatal(err)
	}
	return id, number
}

func (h *harness) place(name string) (id string, number int) {
	h.t.Helper()
	err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_locations (name, kind_id)
		SELECT $1, id FROM filament_location_kinds ORDER BY name LIMIT 1 RETURNING id::text, number`, name).
		Scan(&id, &number)
	if err != nil {
		h.t.Fatal(err)
	}
	return id, number
}

func TestAScanStoresThePhotoDecodesItAndResolvesEachCode(t *testing.T) {
	h := newHarness(t)
	spoolID, spoolNumber := h.spool()
	placeID, placeNumber := h.place("Dry box")
	canvas := snapshot(qr(t, "x", 1), 1500, 600, 0)
	texts := []string{"scadbuddy:spool:" + spoolID, "https://sb.example/x/L-" + jsonInt(placeNumber), "hello"}
	for i, text := range texts {
		draw.Copy(canvas, image.Pt(40+i*490, 100), qr(t, text, 420), image.Rect(0, 0, 420, 420), draw.Src, nil)
	}
	body := encodePNG(t, canvas)
	stored := h.upload(body)
	key := stored["key"].(string)
	if !strings.HasPrefix(key, "scan_image-") || stored["media_type"] != "image/png" || stored["size"] != float64(len(body)) {
		t.Fatalf("stored %v", stored)
	}
	status, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{
		"key": key, "source": "shutter",
		"location": map[string]any{"lat": 43.65, "lon": -79.38, "accuracy_m": 12.5, "at": "2026-11-27T04:00:00Z"},
	})
	if status != 200 {
		t.Fatalf("%d %v", status, sc)
	}
	if sc["actor"] != "user:test#ada" || sc["source"] != "shutter" || sc["error"] != nil {
		t.Errorf("scan %v", sc)
	}
	if img := sc["image"].(map[string]any); img["key"] != key || img["media_type"] != "image/png" {
		t.Errorf("image %v", img)
	}
	if loc := sc["location"].(map[string]any); loc["lat"] != 43.65 || loc["accuracy_m"] != 12.5 || loc["at"] == nil {
		t.Errorf("location %v", loc)
	}
	byText := map[string]map[string]any{}
	for _, c := range sc["codes"].([]any) {
		code := c.(map[string]any)
		byText[code["text"].(string)] = code
	}
	if len(byText) != 3 {
		t.Fatalf("codes %v", sc["codes"])
	}
	if r := byText[texts[0]]["resolved"].(map[string]any); r["kind"] != "spool" || r["id"] != spoolID ||
		r["code"] != "S-"+jsonInt(spoolNumber) || r["archived"] != false {
		t.Errorf("spool %v", r)
	}
	if r := byText[texts[1]]["resolved"].(map[string]any); r["kind"] != "location" || r["id"] != placeID || r["name"] != "Dry box" {
		t.Errorf("place %v", r)
	}
	if byText["hello"]["resolved"] != nil || byText["hello"]["format"] != "qr_code" {
		t.Errorf("text %v", byText["hello"])
	}
	// The row holds its photo until it is deleted.
	id := sc["id"].(string)
	var held int
	_ = h.pool.QueryRow(context.Background(), "SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = 'code_scan' AND holder_id = $2", key, id).Scan(&held)
	if held != 1 {
		t.Errorf("held %d", held)
	}
	// The photo comes back with its type.
	status, image, headers := h.send("GET", "/api/v1/scan/scans/"+id+"/image", "", nil)
	if status != 200 || !bytes.Equal(image, body) || headers.Get("Content-Type") != "image/png" || headers.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("image %d %s", status, headers)
	}
	// Who may see a scan depends on the caller, so no cache keeps the photo (#9714).
	if got := headers.Get("Cache-Control"); got != "private, no-store" {
		t.Errorf("image Cache-Control %q", got)
	}
	// It lists, newest first, and reads alone.
	status, list := h.json("GET", "/api/v1/scan/scans?limit=10", nil)
	if status != 200 || len(list["scans"].([]any)) != 1 {
		t.Errorf("list %d %v", status, list)
	}
	if status, one := h.json("GET", "/api/v1/scan/scans/"+id, nil); status != 200 || one["id"] != id {
		t.Errorf("get %d %v", status, one)
	}
	// A delete takes the row and its hold; the photo goes with the sweep.
	if status, _, _ := h.send("DELETE", "/api/v1/scan/scans/"+id, "", nil); status != 204 {
		t.Errorf("delete %d", status)
	}
	_ = h.pool.QueryRow(context.Background(), "SELECT count(*) FROM blob_refs WHERE holder_kind = 'code_scan' AND holder_id = $1", id).Scan(&held)
	if held != 0 {
		t.Errorf("held after delete %d", held)
	}
	if status, _ := h.json("GET", "/api/v1/scan/scans/"+id, nil); status != 404 {
		t.Errorf("get after delete %d", status)
	}
}

func TestAKindsCodeResolvesAsPythonsDoes(t *testing.T) {
	h := newHarness(t)
	var number int
	var name string
	if err := h.pool.QueryRow(context.Background(), "SELECT number, name FROM item_kinds WHERE id = 'printer'").
		Scan(&number, &name); err != nil {
		t.Fatal(err)
	}
	r, err := Resolve(context.Background(), h.pool, "k"+jsonInt(number))
	if err != nil {
		t.Fatal(err)
	}
	if r == nil || r.Kind != "item_kind" || r.ID != "printer" || r.Code != "K-"+jsonInt(number) ||
		r.Name == nil || *r.Name != name || r.Archived {
		t.Errorf("resolved %+v", r)
	}
}

func (h *harness) spoolType(code string, colourName *string) (id string, number int) {
	h.t.Helper()
	err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT $1, id, '#FFFFFFFF', 1000, $2 FROM filament_materials WHERE name = 'PLA' RETURNING id::text, number`,
		code, colourName).Scan(&id, &number)
	if err != nil {
		h.t.Fatal(err)
	}
	return id, number
}

func (h *harness) item(archived bool) (id string, number int) {
	h.t.Helper()
	err := h.pool.QueryRow(context.Background(), `INSERT INTO items (kind_id, name, archived_at)
		VALUES ('hardware', 'Grease', CASE WHEN $1 THEN now() END) RETURNING id::text, number`, archived).Scan(&id, &number)
	if err != nil {
		h.t.Fatal(err)
	}
	return id, number
}

func TestATypeCodeResolvesAsPythonsDoes(t *testing.T) {
	h := newHarness(t)
	colour := "Charcoal"
	id, number := h.spoolType("10101", &colour)
	r, err := Resolve(context.Background(), h.pool, "t"+jsonInt(number))
	if err != nil {
		t.Fatal(err)
	}
	if r == nil || r.Kind != "spool_type" || r.ID != id || r.Code != "T-"+jsonInt(number) ||
		r.Name == nil || *r.Name != "10101 Charcoal" || r.Archived {
		t.Errorf("resolved %+v", r)
	}
	_, bare := h.spoolType("10102", nil)
	r, err = Resolve(context.Background(), h.pool, "T-"+jsonInt(bare))
	if err != nil || r == nil || r.Name == nil || *r.Name != "10102" {
		t.Errorf("a type with no colour name: %+v, %v", r, err)
	}
}

func TestAnItemCodeResolvesAsPythonsDoes(t *testing.T) {
	h := newHarness(t)
	id, number := h.item(false)
	r, err := Resolve(context.Background(), h.pool, "i"+jsonInt(number))
	if err != nil {
		t.Fatal(err)
	}
	if r == nil || r.Kind != "item" || r.ID != id || r.Code != "I-"+jsonInt(number) ||
		r.Name == nil || *r.Name != "Grease" || r.Archived {
		t.Errorf("resolved %+v", r)
	}
	_, gone := h.item(true)
	r, err = Resolve(context.Background(), h.pool, "I-"+jsonInt(gone))
	if err != nil || r == nil || !r.Archived {
		t.Errorf("an archived item: %+v, %v", r, err)
	}
}

// A spool type's own filament item has the type's id and number (#9006, R-K3-11), so I
// with a type's number names that item and no other. T with the number of an item that
// is no type's names nothing.
func TestATypeNumberNamesItsOwnItem(t *testing.T) {
	h := newHarness(t)
	typeID, typeNumber := h.spoolType("10102", nil)
	_, itemNumber := h.item(false)
	if r, err := Resolve(context.Background(), h.pool, "T-"+jsonInt(itemNumber)); err != nil || r != nil {
		t.Errorf("T with an item's number: %+v, %v", r, err)
	}
	if r, err := Resolve(context.Background(), h.pool, "I-"+jsonInt(typeNumber)); err != nil || r == nil || r.ID != typeID {
		t.Errorf("I with a type's number: %+v, %v", r, err)
	}
}

func TestAScanThatReadsNothingIsKeptWithItsPhoto(t *testing.T) {
	h := newHarness(t)
	for _, c := range []struct {
		body    []byte
		failure any
	}{
		{encodeJPEG(t, snapshot(image.NewGray(image.Rect(0, 0, 1, 1)), 640, 480, 0)), nil},
		{bombPNG(20_000, 20_000), errTooLarge},
	} {
		key := h.upload(c.body)["key"].(string)
		status, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key, "source": "nfc"})
		if status != 200 || len(sc["codes"].([]any)) != 0 || sc["error"] != c.failure || sc["location"] != nil {
			t.Errorf("%d %v", status, sc)
		}
	}
	var rows int
	_ = h.pool.QueryRow(context.Background(), "SELECT count(*) FROM code_scans").Scan(&rows)
	if rows != 2 {
		t.Errorf("%d rows", rows)
	}
}

func TestAScanIsDecodedAgain(t *testing.T) {
	h := newHarness(t)
	key := h.upload(encodePNG(t, qr(t, "S-9", 300)))["key"].(string)
	_, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key})
	id := sc["id"].(string)
	// As if an older decoder had found nothing.
	if _, err := h.pool.Exec(context.Background(), "UPDATE code_scans SET codes = '[]' WHERE id = $1", id); err != nil {
		t.Fatal(err)
	}
	status, again := h.json("POST", "/api/v1/scan/scans/"+id+"/decode", nil)
	if status != 200 || len(again["codes"].([]any)) != 1 || again["source"] != "shutter" {
		t.Errorf("%d %v", status, again)
	}
}

func TestRecordIsAScanFromBytesForAGoCaller(t *testing.T) {
	h := newHarness(t)
	actor := "service:app"
	sc, err := h.scans.Record(context.Background(), encodePNG(t, qr(t, "L-404", 300)),
		Input{Source: "app", Actor: &actor})
	if err != nil {
		t.Fatal(err)
	}
	if sc.Source != "app" || len(sc.Codes) != 1 || sc.Codes[0].Text != "L-404" || sc.Codes[0].Resolved != nil ||
		*sc.Actor != actor || sc.Image.MediaType != "image/png" {
		t.Errorf("%+v", sc)
	}
}

func TestRefusedUploadsAndScans(t *testing.T) {
	h := newHarness(t)
	// A type the page may not declare, an empty photo, and one past the kind's limit.
	for name, ask := range map[string]struct {
		body      []byte
		mediaType string
		status    int
	}{
		"HEIC":      {heic, "image/heic", http.StatusUnsupportedMediaType},
		"text":      {[]byte("not a photo"), "text/plain", http.StatusUnsupportedMediaType},
		"empty":     {nil, "image/jpeg", http.StatusUnprocessableEntity},
		"too large": {make([]byte, blobstore.Kinds[Kind]+1), "image/jpeg", http.StatusRequestEntityTooLarge},
	} {
		if status, out := h.begin(ask.body, ask.mediaType); status != ask.status {
			t.Errorf("%s: %d %v", name, status, out)
		}
	}
	// The bytes sent to core.
	for name, body := range map[string][]byte{"HEIC": heic, "text": []byte("not a photo"), "empty": nil} {
		status, out, _ := h.send("POST", "/api/v1/scan/images", "image/heic", body)
		if status == 200 || !bytes.Contains(out, []byte("image_not_supported")) {
			t.Errorf("%s sent: %d %s", name, status, out)
		}
	}
	if status, _, _ := h.send("POST", "/api/v1/scan/images", "image/jpeg", make([]byte, blobstore.Kinds[Kind]+1)); status != http.StatusRequestEntityTooLarge {
		t.Errorf("too large sent: %d", status)
	}
	// Bytes that are no photo, declared as one: committed, then refused, and held by nothing.
	for name, body := range map[string][]byte{"HEIC": heic, "text": []byte("not a photo")} {
		_, upload := h.begin(body, "image/jpeg")
		h.put(upload, body)
		if status, out := h.commit(upload); status != http.StatusUnsupportedMediaType || out["reason"] != "image_not_supported" {
			t.Errorf("%s: %d %v", name, status, out)
		}
	}
	// Another person's upload is not theirs to commit.
	photo := encodePNG(t, qr(t, "S-2", 200))
	_, upload := h.begin(photo, "image/png")
	h.put(upload, photo)
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#bob", SessionKind: "login"}
	if status, out := h.commit(upload); status != http.StatusNotFound || out["reason"] != "upload_not_found" {
		t.Errorf("another's commit: %d %v", status, out)
	}
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#ada", SessionKind: "login"}
	if status, out := h.commit(upload); status != 200 || out["media_type"] != "image/png" {
		t.Errorf("own commit: %d %v", status, out)
	}
	// A service's upload is not an anonymous caller's to commit, nor the other way (#11045).
	agent := auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}
	for _, pair := range [][2]auth.Caller{{agent, {Kind: auth.KindAnonymous}}, {{Kind: auth.KindAnonymous}, agent}} {
		h.who = pair[0]
		_, theirs := h.begin(photo, "image/png")
		h.put(theirs, photo)
		h.who = pair[1]
		if status, out := h.commit(theirs); status != http.StatusNotFound || out["reason"] != "upload_not_found" {
			t.Errorf("%s committed %s's upload: %d %v", pair[1].Kind, pair[0].Kind, status, out)
		}
	}
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#ada", SessionKind: "login"}
	// A key that is no scan photo, or none at all.
	if _, err := h.pool.Exec(context.Background(), `INSERT INTO store_blobs (key, sha256, kind, backend, backend_id, size)
		VALUES ('tag_dump-x', 'x', 'tag_dump', 's3', 't/tag_dump/x', 1)`); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"tag_dump-x", "scan_image-" + strings.Repeat("0", 64)} {
		if status, out := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key}); status != 404 || out["reason"] != "image_not_found" {
			t.Errorf("%s: %d %v", key, status, out)
		}
	}
	// A location out of range, and a source no one sends.
	key := h.upload(encodePNG(t, qr(t, "S-1", 200)))["key"].(string)
	for _, body := range []map[string]any{
		{"key": key, "location": map[string]any{"lat": 91, "lon": 0}},
		{"key": key, "location": map[string]any{"lon": 0}},
		{"key": key, "source": "camera"},
	} {
		if status, out := h.json("POST", "/api/v1/scan/codes", body); status != 422 {
			t.Errorf("%v: %d %v", body, status, out)
		}
	}
	if status, _ := h.json("GET", "/api/v1/scan/scans/not-an-id", nil); status != 404 {
		t.Errorf("bad id: %d", status)
	}
	// A missing lon is named as lon.
	if _, out := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key, "location": map[string]any{"lat": 1}}); !strings.Contains(fmt.Sprint(out), "lon") {
		t.Errorf("missing lon: %v", out)
	}
}

func TestAPersonSeesOnlyTheirOwnScans(t *testing.T) {
	h := newHarness(t)
	key := h.upload(encodePNG(t, qr(t, "S-1", 200)))["key"].(string)
	_, made := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key, "location": map[string]any{"lat": 1, "lon": 2}})
	id := made["id"].(string)
	h.who = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#bob", SessionKind: "login"}
	if _, out := h.json("GET", "/api/v1/scan/scans", nil); len(out["scans"].([]any)) != 0 {
		t.Errorf("bob lists ada's scan: %v", out)
	}
	for _, path := range []string{"/api/v1/scan/scans/" + id, "/api/v1/scan/scans/" + id + "/image"} {
		if status, _ := h.json("GET", path, nil); status != 404 {
			t.Errorf("bob reads %s: %d", path, status)
		}
	}
	for _, method := range []string{"POST", "DELETE"} {
		path := "/api/v1/scan/scans/" + id
		if method == "POST" {
			path += "/decode"
		}
		if status, _ := h.json(method, path, nil); status != 404 {
			t.Errorf("bob %s %s: %d", method, path, status)
		}
	}
	var holds int
	if err := h.pool.QueryRow(context.Background(), "SELECT count(*) FROM blob_refs WHERE holder_kind = $1 AND holder_id = $2", Holder, id).Scan(&holds); err != nil || holds != 1 {
		t.Errorf("bob's delete dropped ada's photo hold: %d %v", holds, err)
	}
	h.who = auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}
	if _, out := h.json("GET", "/api/v1/scan/scans", nil); len(out["scans"].([]any)) != 1 {
		t.Errorf("a service sees every scan: %v", out)
	}
	// Anyone else (anonymous, as under auth off or observe) sees no person's scan, and only the
	// scans made with no actor.
	h.who = auth.Caller{Kind: auth.KindAnonymous}
	if _, out := h.json("GET", "/api/v1/scan/scans", nil); len(out["scans"].([]any)) != 0 {
		t.Errorf("an anonymous caller lists ada's scan: %v", out)
	}
	if status, _ := h.json("GET", "/api/v1/scan/scans/"+id, nil); status != 404 {
		t.Errorf("an anonymous caller reads ada's scan: %d", status)
	}
	_, mine := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": key})
	if _, out := h.json("GET", "/api/v1/scan/scans", nil); len(out["scans"].([]any)) != 1 || out["scans"].([]any)[0].(map[string]any)["id"] != mine["id"] {
		t.Errorf("an anonymous caller lists its own scan only: %v", out)
	}
}

// devicePhoto is a paired device's photo read for owner, as the devices area's result writes
// it (#8244): the photo stored as a scan_image blob, and its device and call.
func (h *harness) devicePhoto(owner string, body []byte) string {
	h.t.Helper()
	stored, err := h.scans.Store(context.Background(), body)
	if err != nil {
		h.t.Fatal(err)
	}
	var id string
	if err := h.pool.QueryRow(context.Background(), `WITH d AS (
		INSERT INTO devices (owner, name, model, app_version, capabilities)
		VALUES ($1, 'Phone', 'Pixel', '1.0', ARRAY['code.scan']) RETURNING id),
	c AS (INSERT INTO device_calls (device_id, caller, caller_kind, method, timeout_s, deadline, outcome, ended_at)
		SELECT id, $1, 'person', 'code.scan', 60, now(), 'done', now() FROM d RETURNING id, device_id)
	INSERT INTO device_reads (device_id, call_id, kind, blob_key, media_type)
		SELECT device_id, id, 'photo', $2, $3 FROM c RETURNING id::text`,
		owner, stored.Key, stored.MediaType).Scan(&id); err != nil {
		h.t.Fatal(err)
	}
	return id
}

func TestCodeScanFromDeviceRead(t *testing.T) {
	h := newHarness(t)
	_, number := h.spool()
	body := encodePNG(t, qr(t, "S-"+jsonInt(number), 300))
	read := h.devicePhoto(h.who.Principal, body)
	status, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": read})
	if status != 200 {
		t.Fatalf("%d %v", status, sc)
	}
	codes := sc["codes"].([]any)
	if sc["source"] != "app" || sc["actor"] != h.who.Principal || len(codes) != 1 ||
		codes[0].(map[string]any)["resolved"].(map[string]any)["kind"] != "spool" {
		t.Errorf("scan %v", sc)
	}
	if img := sc["image"].(map[string]any); !strings.HasPrefix(img["key"].(string), "scan_image-") || img["media_type"] != "image/png" {
		t.Errorf("image %v", img)
	}
	// The body may name its source; a key with a read_id is refused.
	if status, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": read, "key": nil, "source": "nfc"}); status != 200 || sc["source"] != "nfc" {
		t.Errorf("source: %d %v", status, sc)
	}
	if status, _ := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": read, "key": "scan_image-x"}); status != 422 {
		t.Errorf("read_id and key: %d", status)
	}
	// A null read_id is a scan by key; a tag read is no photo.
	key := sc["image"].(map[string]any)["key"]
	if status, out := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": nil, "key": key}); status != 200 || out["source"] != "shutter" {
		t.Errorf("null read_id: %d %v", status, out)
	}
	var tagRead string
	if err := h.pool.QueryRow(context.Background(), `WITH c AS (
		INSERT INTO device_calls (device_id, caller, caller_kind, method, timeout_s, deadline, outcome, ended_at)
		SELECT device_id, $2, 'person', 'nfc.read', 60, now(), 'done', now() FROM device_reads WHERE id = $1::uuid
		RETURNING id, device_id)
	INSERT INTO device_reads (device_id, call_id, kind, uid, blob_key, media_type)
		SELECT device_id, id, 'nfc', '9CC69CE3', 'tag_dump-x', 'application/json' FROM c RETURNING id::text`,
		read, h.who.Principal).Scan(&tagRead); err != nil {
		t.Fatal(err)
	}
	if status, out := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": tagRead}); status != 422 || out["reason"] != "read_not_a_photo" {
		t.Errorf("a tag read: %d %v", status, out)
	}
}

func TestCodeScanFromAnotherPersonsDeviceReadIsNotFound(t *testing.T) {
	h := newHarness(t)
	read := h.devicePhoto("user:test#bob", encodePNG(t, qr(t, "S-1", 200)))
	for _, id := range []string{read, "not-an-id", "00000000-0000-0000-0000-000000000000"} {
		if status, out := h.json("POST", "/api/v1/scan/codes", map[string]any{"read_id": id}); status != 404 {
			t.Errorf("read %s: %d %v", id, status, out)
		}
	}
	var rows int
	_ = h.pool.QueryRow(context.Background(), "SELECT count(*) FROM code_scans").Scan(&rows)
	if rows != 0 {
		t.Errorf("%d scans of another person's read", rows)
	}
}

// heldDevicePhoto is devicePhoto with the hold its upload left: its blob held as
// (device_call, <call id>) (#8251). It answers the read's id, its blob key and its call's id.
func (h *harness) heldDevicePhoto(code string) (read, key, call string) {
	h.t.Helper()
	ctx := context.Background()
	read = h.devicePhoto(h.who.Principal, encodePNG(h.t, qr(h.t, code, 200)))
	if err := h.pool.QueryRow(ctx, "SELECT blob_key, call_id::text FROM device_reads WHERE id = $1::uuid",
		read).Scan(&key, &call); err != nil {
		h.t.Fatal(err)
	}
	if _, err := h.pool.Exec(ctx, "INSERT INTO blob_refs (key, holder_kind, holder_id) VALUES ($1, 'device_call', $2)",
		key, call); err != nil {
		h.t.Fatal(err)
	}
	return read, key, call
}

// A code scan from a device read takes a share lock on the read before it writes its hold, in
// the same transaction, as a tag read does (#8251). A retention sweep that deletes the read's
// call first makes the scan wait. When the sweep rolls back, the scan writes its hold, and the
// sweep that runs after it leaves that hold. When the sweep commits, the read is gone, and the
// scan is a 404 that writes no row.
func TestACodeScanFromADeviceReadWaitsForTheRetentionSweep(t *testing.T) {
	h := newHarness(t)
	ctx := context.Background()
	type answer struct {
		status int
		body   map[string]any
	}
	count := func(q string, args ...any) int {
		t.Helper()
		var n int
		if err := h.pool.QueryRow(ctx, q, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	// scanWhileSwept starts the sweep's delete of call in a transaction, posts a scan of read,
	// waits until the scan waits on a lock, then ends the sweep's transaction with end.
	scanWhileSwept := func(read, call string, end func(tx pgx.Tx) error) answer {
		t.Helper()
		tx, err := h.pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx) //nolint:errcheck // a no-op once end ran
		if _, err := tx.Exec(ctx, "DELETE FROM blob_refs WHERE holder_kind = 'device_call' AND holder_id = $1", call); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, "DELETE FROM device_calls WHERE id = $1::uuid", call); err != nil {
			t.Fatal(err)
		}
		done := make(chan answer, 1)
		go func() {
			raw, _ := json.Marshal(map[string]any{"read_id": read})
			res, err := http.Post(h.api+"/api/v1/scan/codes", "application/json", bytes.NewReader(raw))
			if err != nil {
				done <- answer{status: -1, body: map[string]any{"error": err.Error()}}
				return
			}
			defer res.Body.Close()
			var body map[string]any
			_ = json.NewDecoder(res.Body).Decode(&body)
			done <- answer{res.StatusCode, body}
		}()
		for deadline := time.Now().Add(20 * time.Second); ; {
			waiting := count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
				AND wait_event_type = 'Lock' AND query LIKE '%FOR SHARE%'`)
			if waiting > 0 {
				break
			}
			select {
			case got := <-done:
				t.Fatalf("the scan did not wait for the sweep: %d %v", got.status, got.body)
			default:
			}
			if time.Now().After(deadline) {
				t.Fatal("the scan never waited on the device read's lock")
			}
			time.Sleep(20 * time.Millisecond)
		}
		if err := end(tx); err != nil {
			t.Fatal(err)
		}
		return <-done
	}

	read, key, call := h.heldDevicePhoto("S-1")
	got := scanWhileSwept(read, call, func(tx pgx.Tx) error { return tx.Rollback(ctx) })
	if got.status != 200 {
		t.Fatalf("after a rolled back sweep: %d %v", got.status, got.body)
	}
	if n := count("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = $2 AND holder_id = $3",
		key, Holder, got.body["id"]); n != 1 {
		t.Fatalf("the scan holds its photo %d times", n)
	}
	if _, err := h.pool.Exec(ctx, "UPDATE device_calls SET ended_at = now() - interval '8 days' WHERE id = $1::uuid", call); err != nil {
		t.Fatal(err)
	}
	swept, err := (&devices.CallRetention{Pool: h.pool, Keep: devices.DefaultRetention}).Sweep(ctx)
	if err != nil || swept.Calls != 1 || swept.Reads != 1 || swept.Holds != 1 {
		t.Fatalf("sweep: %+v %v", swept, err)
	}
	if n := count("SELECT count(*) FROM blob_refs WHERE key = $1 AND holder_kind = $2", key, Holder); n != 1 {
		t.Errorf("after the sweep the scan holds its photo %d times", n)
	}

	read, _, call = h.heldDevicePhoto("S-2")
	scans := count("SELECT count(*) FROM code_scans")
	got = scanWhileSwept(read, call, func(tx pgx.Tx) error { return tx.Commit(ctx) })
	if got.status != 404 || got.body["reason"] != "read_not_found" {
		t.Fatalf("after a committed sweep: %d %v", got.status, got.body)
	}
	if n := count("SELECT count(*) FROM code_scans"); n != scans {
		t.Errorf("%d scans, not %d", n, scans)
	}
}

// actor is a person's write, as a property's updated_by holds it.
const actor = `{"kind":"browser","principal":null,"session":null,"run_id":null}`

// property sets kind:ref's key to value, as entities/properties.py does.
func (h *harness) property(kind, ref, key string, value any) {
	h.t.Helper()
	raw, _ := json.Marshal(value)
	ctx := context.Background()
	var entity string
	if err := h.pool.QueryRow(ctx, `INSERT INTO entities (kind, ref) VALUES ($1, $2)
		ON CONFLICT (kind, ref) DO UPDATE SET kind = EXCLUDED.kind RETURNING id::text`, kind, ref).Scan(&entity); err != nil {
		h.t.Fatal(err)
	}
	if _, err := h.pool.Exec(ctx, `INSERT INTO entity_properties (entity_id, key, value, updated_by)
		VALUES ($1, $2, $3::jsonb, $4::jsonb) ON CONFLICT (entity_id, key) DO UPDATE SET value = EXCLUDED.value`,
		entity, key, string(raw), actor); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) archiveSpool(id string) {
	h.t.Helper()
	if _, err := h.pool.Exec(context.Background(), "UPDATE filament_spools SET archived_at = now() WHERE id = $1", id); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) resolve(text string) *Resolved {
	h.t.Helper()
	r, err := Resolve(context.Background(), h.pool, text)
	if err != nil {
		h.t.Fatal(err)
	}
	return r
}

// #8470: a text that is no ScadBuddy code resolves to the one thing whose property value
// equals it, in any case; a GTIN equals its GTIN-14 form, and a list item counts.
func TestAPropertyValueResolvesToItsOneThing(t *testing.T) {
	h := newHarness(t)
	spoolID, spoolNumber := h.spool()
	h.property("spool", spoolID, "lot_number", "01560625Z")
	r := h.resolve(" 01560625z ")
	if r == nil || r.Kind != "spool" || r.ID != spoolID || r.Code != "S-"+jsonInt(spoolNumber) || r.Name != nil || r.Archived {
		t.Fatalf("the lot: %+v", r)
	}
	colour := "Bronze"
	typeID, typeNumber := h.spoolType("SILK-BR", &colour)
	h.property("spool_type", typeID, "gtin", []string{"06975337041234", "4012345678901"})
	for _, text := range []string{"6975337041234", "06975337041234", "4012345678901"} {
		r = h.resolve(text)
		if r == nil || r.Kind != "spool_type" || r.ID != typeID || r.Code != "T-"+jsonInt(typeNumber) ||
			r.Name == nil || *r.Name != "SILK-BR Bronze" {
			t.Errorf("%s: %+v", text, r)
		}
	}
	// A part of a value, a number value, a short text and a typed code's shape name nothing.
	h.property("spool", spoolID, "empty_weight", 25000)
	h.property("spool", spoolID, "note", "abc")
	// ParseCode refuses a number 0 and one past 10 digits, so only typedShape keeps these
	// shapes from the property values.
	h.property("spool", spoolID, "alias", "S-00")
	h.property("spool", spoolID, "aliases", []string{"S12345678901"})
	for _, text := range []string{"0156062", "697533704123", "25000", "abc", "S-00", "s00", "S12345678901", "https://sb.example/x/S-00", "scadbuddy:01560625Z"} {
		if r := h.resolve(text); r != nil {
			t.Errorf("%q: %+v", text, r)
		}
	}
}

// #8470: a lot is often on many spools. One live spool of it resolves even when older ones
// are archived; two live spools, or only archived ones, resolve to nothing.
func TestALotResolvesOnlyToItsOneLiveSpool(t *testing.T) {
	h := newHarness(t)
	old, _ := h.spool()
	h.property("spool", old, "lot_number", "LOT-77")
	h.archiveSpool(old)
	if r := h.resolve("lot-77"); r == nil || r.ID != old || !r.Archived {
		t.Fatalf("one archived spool: %+v", r)
	}
	open, _ := h.spool()
	h.property("spool", open, "lot_number", "LOT-77")
	if r := h.resolve("LOT-77"); r == nil || r.ID != open || r.Archived {
		t.Fatalf("one live spool and an archived one: %+v", r)
	}
	other, _ := h.spool()
	h.property("spool", other, "lot_number", "LOT-77")
	if r := h.resolve("LOT-77"); r != nil {
		t.Errorf("two live spools: %+v", r)
	}
	h.archiveSpool(open)
	h.archiveSpool(other)
	if r := h.resolve("LOT-77"); r != nil {
		t.Errorf("only archived spools: %+v", r)
	}
}

// #8470: a spool type and its own item share an id (#9006); the same value on both is one
// thing, the type. A value on a spool and on a type is two things.
func TestATypeAndItsOwnItemAreOneThing(t *testing.T) {
	h := newHarness(t)
	typeID, _ := h.spoolType("10103", nil)
	h.property("spool_type", typeID, "mpn", "MPN-4410")
	h.property("item", typeID, "mpn", "MPN-4410")
	if r := h.resolve("mpn-4410"); r == nil || r.Kind != "spool_type" || r.ID != typeID {
		t.Fatalf("a type and its item: %+v", r)
	}
	spoolID, _ := h.spool()
	h.property("spool", spoolID, "mpn", "MPN-4410")
	if r := h.resolve("MPN-4410"); r != nil {
		t.Errorf("a spool and a type: %+v", r)
	}
}

// #8470: a scan's code resolves by a property value too.
func TestAScannedLotOpensItsSpool(t *testing.T) {
	h := newHarness(t)
	spoolID, _ := h.spool()
	h.property("spool", spoolID, "lot_number", "01560625Z")
	canvas := snapshot(qr(t, "x", 1), 600, 600, 0)
	draw.Copy(canvas, image.Pt(90, 90), qr(t, "01560625Z", 420), image.Rect(0, 0, 420, 420), draw.Src, nil)
	stored := h.upload(encodePNG(t, canvas))
	status, sc := h.json("POST", "/api/v1/scan/codes", map[string]any{"key": stored["key"]})
	if status != 200 {
		t.Fatalf("%d %v", status, sc)
	}
	found := sc["codes"].([]any)
	if len(found) != 1 {
		t.Fatalf("codes %v", found)
	}
	if r, _ := found[0].(map[string]any)["resolved"].(map[string]any); r == nil || r["kind"] != "spool" || r["id"] != spoolID {
		t.Errorf("resolved %v", found[0])
	}
}

// An upload needs the S3 store: on another backend it is a 503 not_configured (#11045).
func TestAnUploadOffS3IsNotConfigured(t *testing.T) {
	h := newHarness(t)
	h.env["SCADBUDDY_STORE_BACKEND"] = "local"
	if status, out := h.begin(encodePNG(t, qr(t, "S-1", 200)), "image/png"); status != http.StatusServiceUnavailable || out["reason"] != "not_configured" {
		t.Fatalf("%d %v", status, out)
	}
}
