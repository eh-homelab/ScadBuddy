package printrecordings

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Segment is one camera_segments row a playlist names. Each object starts with its own init
// section, InitBytes long (spec D15).
type Segment struct {
	Key           string
	StartedAt     time.Time
	DurationMS    int64
	Bytes         int64
	InitBytes     int64
	InitSHA256    string
	Discontinuity bool
}

// gapAllowed is how far apart two segments may be and still play as one stream; past it the
// playlist marks a discontinuity, as a reconnect or a handover gives the player new
// timestamps.
const gapAllowed = 500 * time.Millisecond

// Playlist is the HLS media playlist of segs (spec §6.4), each at urls[i]. Each segment is
// the byte range after its object's init section; an EXT-X-MAP names that init section of
// the first segment, of each segment after a discontinuity, and of a segment whose init
// differs from the one mapped. EXT-X-PROGRAM-DATE-TIME is on the first segment and after each
// discontinuity, so the player shows the clock time. Open (live) is an EVENT playlist
// without EXT-X-ENDLIST, which the player reloads; else VOD with EXT-X-ENDLIST.
func Playlist(segs []Segment, urls []string, open bool) string {
	var b strings.Builder
	target := int64(1)
	for _, s := range segs {
		target = max(target, int64(math.Ceil(float64(s.DurationMS)/1000)))
	}
	kind := "VOD"
	if open {
		kind = "EVENT"
	}
	fmt.Fprintf(&b, "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n"+
		"#EXT-X-PLAYLIST-TYPE:%s\n#EXT-X-INDEPENDENT-SEGMENTS\n", target, kind)
	mapped := ""
	var end time.Time
	for i, s := range segs {
		broken := i > 0 && (s.Discontinuity || s.StartedAt.Sub(end).Abs() > gapAllowed)
		if broken {
			b.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		if i == 0 || broken {
			fmt.Fprintf(&b, "#EXT-X-PROGRAM-DATE-TIME:%s\n", s.StartedAt.UTC().Format("2006-01-02T15:04:05.000Z"))
		}
		if i == 0 || broken || s.InitSHA256 != mapped {
			fmt.Fprintf(&b, "#EXT-X-MAP:URI=\"%s\",BYTERANGE=\"%d@0\"\n", urls[i], s.InitBytes)
			mapped = s.InitSHA256
		}
		fmt.Fprintf(&b, "#EXTINF:%.3f,\n#EXT-X-BYTERANGE:%d@%d\n%s\n",
			float64(s.DurationMS)/1000, s.Bytes-s.InitBytes, s.InitBytes, urls[i])
		end = s.StartedAt.Add(time.Duration(s.DurationMS) * time.Millisecond)
	}
	if !open {
		b.WriteString("#EXT-X-ENDLIST\n")
	}
	return b.String()
}

// querier is a pool or a transaction.
type querier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// segmentsIn are the printer's indexed segments that overlap [from, to], oldest first. Of
// the segment a handover repeats (spec D14), both stay: the second carries discontinuity.
func segmentsIn(ctx context.Context, db querier, printer string, from, to time.Time) ([]Segment, error) {
	rows, err := db.Query(ctx, `SELECT object_key, started_at, duration_ms, bytes, init_bytes, init_sha256,
		discontinuity FROM camera_segments
		WHERE printer_id = $1::uuid AND started_at < $3::timestamptz AND started_at > $2::timestamptz - interval '1 minute'
		  AND started_at + duration_ms * interval '1 millisecond' > $2::timestamptz
		ORDER BY started_at, id`, printer, from, to)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Segment, error) {
		var s Segment
		err := row.Scan(&s.Key, &s.StartedAt, &s.DurationMS, &s.Bytes, &s.InitBytes, &s.InitSHA256, &s.Discontinuity)
		return s, err
	})
}

// Span is a stretch of a printer's footage with no gap over gapAllowed.
type Span struct {
	From time.Time `json:"from"`
	To   time.Time `json:"to"`
}

// spans joins segs into the stretches the player can seek in.
func spans(segs []Segment) []Span {
	out := []Span{}
	for _, s := range segs {
		end := s.StartedAt.Add(time.Duration(s.DurationMS) * time.Millisecond)
		if n := len(out); n > 0 && !s.StartedAt.After(out[n-1].To.Add(gapAllowed)) {
			out[n-1].To = maxTime(out[n-1].To, end)
			continue
		}
		out = append(out, Span{From: s.StartedAt, To: end})
	}
	return out
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}
