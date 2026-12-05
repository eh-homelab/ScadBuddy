package invoiceproposal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// colourCodesPath is Python's lookup in Bambu Studio's colour table
// (api/filament_purchasing.py `bambu_colour_code`). The table is a file of the API's image,
// so core asks Python for it, as internal/tagreads does for a tag's colours.
const colourCodesPath = "/api/v1/filament/bambu-colour-codes"

// colourAnswerMax bounds Python's answer to one lookup.
const colourAnswerMax = 64 << 10

// colourBudget bounds one lookup.
const colourBudget = 10 * time.Second

// Colour is a Bambu colour code's entry: its name and colours (#RRGGBBAA, one per colour of
// the spool). FilaType (such as "PLA Silk") and FilaID (such as "GFA00") are the table's;
// a colour given in the proposal's body has neither.
type Colour struct {
	Name     string   `json:"name"`
	RGBA     []string `json:"rgba"`
	FilaType *string  `json:"fila_type"`
	FilaID   *string  `json:"fila_id"`
}

// errColourTableMissing is Python's 503: the image has no colour table.
var errColourTableMissing = errors.New("the API's image has no Bambu colour table")

// Colours looks up a colour code. A code the table does not have is nil with no error;
// a missing table is errColourTableMissing.
type Colours interface {
	Colour(r *http.Request, code string) (*Colour, error)
}

// UpstreamColours asks Python's colour route through Upstream (core's forward to the
// Python API), with the request's own credentials.
type UpstreamColours struct {
	Upstream http.Handler
}

// Colour is GET colourCodesPath?code=<code>: 200 the entry, 404 none, 503 no table.
func (u UpstreamColours) Colour(r *http.Request, code string) (*Colour, error) {
	ctx, cancel := context.WithTimeout(r.Context(), colourBudget)
	defer cancel()
	out := r.Clone(ctx)
	out.Method = http.MethodGet
	out.URL = &url.URL{Path: colourCodesPath, RawQuery: url.Values{"code": {code}}.Encode()}
	out.RequestURI = ""
	out.Header = r.Header.Clone()
	for _, h := range []string{"Content-Type", "Content-Length", "Idempotency-Key"} {
		out.Header.Del(h)
	}
	out.Body = http.NoBody
	out.ContentLength = 0
	rec := &recorder{header: http.Header{}}
	u.Upstream.ServeHTTP(rec, out)
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("the Bambu colour code lookup did not answer: %w", err)
	}
	switch rec.status() {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, nil
	case http.StatusServiceUnavailable:
		return nil, errColourTableMissing
	default:
		return nil, fmt.Errorf("the Bambu colour code lookup answered %d", rec.status())
	}
	if rec.body.Len() > colourAnswerMax {
		return nil, fmt.Errorf("the Bambu colour code answer is %d bytes", rec.body.Len())
	}
	var c Colour
	if err := json.Unmarshal(rec.body.Bytes(), &c); err != nil || strings.TrimSpace(c.Name) == "" || len(c.RGBA) == 0 {
		return nil, fmt.Errorf("the Bambu colour code answer has no name or colour: %v", err)
	}
	return &c, nil
}

// recorder keeps an upstream answer in memory.
type recorder struct {
	header http.Header
	code   int
	body   limitedBuffer
}

func (r *recorder) Header() http.Header { return r.header }

func (r *recorder) WriteHeader(code int) {
	if r.code == 0 {
		r.code = code
	}
}

func (r *recorder) Write(b []byte) (int, error) {
	r.WriteHeader(http.StatusOK)
	return r.body.Write(b)
}

func (r *recorder) status() int {
	if r.code == 0 {
		return http.StatusOK
	}
	return r.code
}

// limitedBuffer keeps at most colourAnswerMax + 1 bytes and counts the rest, so a large
// answer is refused without being held.
type limitedBuffer struct {
	data []byte
	n    int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := colourAnswerMax + 1 - len(b.data); room > 0 {
		b.data = append(b.data, p[:min(room, len(p))]...)
	}
	b.n += len(p)
	return len(p), nil
}

func (b *limitedBuffer) Len() int      { return b.n }
func (b *limitedBuffer) Bytes() []byte { return b.data }
