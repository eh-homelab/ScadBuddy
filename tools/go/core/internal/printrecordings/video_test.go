package printrecordings

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// fakeSigner signs each key as https://bucket/<key>?sig and counts its calls.
type fakeSigner struct{ calls int }

func (f *fakeSigner) Sign(_ context.Context, keys []string) ([]string, error) {
	f.calls++
	out := make([]string, len(keys))
	for i, k := range keys {
		out[i] = "https://bucket/" + k + "?sig"
	}
	return out, nil
}

var t0 = time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)

func TestThePlaylistMapsEachInitAndMarksBreaks(t *testing.T) {
	seg := func(n int, at time.Duration, sha string, disc bool) Segment {
		return Segment{Key: "k" + string(rune('0'+n)), StartedAt: t0.Add(at), DurationMS: 4000, Bytes: 1000,
			InitBytes: 100, InitSHA256: sha, Discontinuity: disc}
	}
	segs := []Segment{seg(0, 0, "a", false), seg(1, 4*time.Second, "a", false),
		seg(2, 20*time.Second, "a", false), seg(3, 24*time.Second, "b", false), seg(4, 28*time.Second, "b", true)}
	urls := []string{"u0", "u1", "u2", "u3", "u4"}
	want := `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T10:00:00.000Z
#EXT-X-MAP:URI="u0",BYTERANGE="100@0"
#EXTINF:4.000,
#EXT-X-BYTERANGE:900@100
u0
#EXTINF:4.000,
#EXT-X-BYTERANGE:900@100
u1
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T10:00:20.000Z
#EXT-X-MAP:URI="u2",BYTERANGE="100@0"
#EXTINF:4.000,
#EXT-X-BYTERANGE:900@100
u2
#EXT-X-MAP:URI="u3",BYTERANGE="100@0"
#EXTINF:4.000,
#EXT-X-BYTERANGE:900@100
u3
#EXT-X-DISCONTINUITY
#EXT-X-PROGRAM-DATE-TIME:2026-12-02T10:00:28.000Z
#EXT-X-MAP:URI="u4",BYTERANGE="100@0"
#EXTINF:4.000,
#EXT-X-BYTERANGE:900@100
u4
#EXT-X-ENDLIST
`
	if got := Playlist(segs, urls, false); got != want {
		t.Fatalf("got\n%s", got)
	}
	if got := Playlist(segs[:1], urls[:1], true); !strings.Contains(got, "PLAYLIST-TYPE:EVENT") ||
		strings.Contains(got, "ENDLIST") {
		t.Fatalf("an open playlist: %s", got)
	}
	if got := spans(segs); len(got) != 2 || !got[0].To.Equal(t0.Add(8*time.Second)) ||
		!got[1].From.Equal(t0.Add(20*time.Second)) || !got[1].To.Equal(t0.Add(32*time.Second)) {
		t.Fatalf("spans %+v", got)
	}
}

// footageSeed adds the H2C's segments every 4 s from 09:59 to 12:02 on 2026-12-02.
func footageSeed(t *testing.T, pool *pgxpool.Pool) {
	footageSeedAt(t, pool, "", "HH24MISS")
}

// footageSeedAt names each segment `<prefix>camera/<printer>/<to_char(started_at, name)>.mp4`.
func footageSeedAt(t *testing.T, pool *pgxpool.Pool, prefix, name string) {
	if _, err := pool.Exec(t.Context(), `INSERT INTO camera_segments (printer_id, started_at, duration_ms,
		object_key, bytes, init_bytes, init_sha256, recorder)
		SELECT $1::uuid, g, 4000, $2 || 'camera/' || $1::text || '/' || to_char(g, $3) || '.mp4', 1000, 100, 'a', 'r'
		FROM generate_series('2026-12-02T09:59:00Z'::timestamptz, '2026-12-02T12:02:00Z', interval '4 seconds') g`,
		h2c, prefix, name); err != nil {
		t.Fatal(err)
	}
}

func TestARecordingsPlaylistIsItsRangeWithLeadAndTail(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	signer := &fakeSigner{}
	var body string
	if code := send(t, pool, signer, http.MethodGet, listPath+"/"+done+"/index.m3u8", "", &body); code != 200 {
		t.Fatal(code, body)
	}
	// 09:59:30 to 12:01:00: the first segment overlapping 09:59:30 starts at 09:59:28.
	if !strings.Contains(body, "/095928.mp4") || strings.Contains(body, "/095924.mp4") ||
		!strings.Contains(body, "/120056.mp4") || strings.Contains(body, "/120100.mp4") ||
		!strings.HasSuffix(body, "#EXT-X-ENDLIST\n") || signer.calls != 1 {
		t.Fatalf("%d calls\n%s", signer.calls, body)
	}
	// The settings move the lead and the tail.
	if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES
		('camera_print_lead_seconds', '0'), ('camera_print_tail_seconds', '0')`); err != nil {
		t.Fatal(err)
	}
	send(t, pool, signer, http.MethodGet, listPath+"/"+done+"/index.m3u8", "", &body)
	if strings.Contains(body, "/095956.mp4") || !strings.Contains(body, "/100000.mp4") ||
		!strings.Contains(body, "/115956.mp4") || strings.Contains(body, "/120000.mp4") {
		t.Fatal(body)
	}
	// A recording still printing is an EVENT playlist.
	send(t, pool, signer, http.MethodGet, listPath+"/"+open+"/index.m3u8", "", &body)
	if !strings.Contains(body, "PLAYLIST-TYPE:EVENT") || strings.Contains(body, "ENDLIST") {
		t.Fatal(body)
	}
	if code := send(t, pool, nil, http.MethodGet, listPath+"/"+done+"/index.m3u8", "", nil); code != 503 {
		t.Errorf("no signer: %d", code)
	}
	if code := send(t, pool, signer, http.MethodGet, listPath+"/"+gone+"/index.m3u8", "", nil); code != 404 {
		t.Errorf("a deleted recording: %d", code)
	}
}

func TestTheRewindIsAnyRangeOfAPrintersFootage(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	signer := &fakeSigner{}
	var body string
	path := "/api/v1/prints/footage/" + h2c + "/index.m3u8?from=2026-12-02T11:00:00Z&to=2026-12-02T11:00:10Z"
	if code := send(t, pool, signer, http.MethodGet, path, "", &body); code != 200 {
		t.Fatal(code, body)
	}
	if strings.Count(body, "#EXTINF") != 3 || !strings.Contains(body, "VOD") {
		t.Fatal(body)
	}
	for _, bad := range []string{"?from=nope", "?to=2026-12-02T11:00:00Z",
		"?from=2026-12-02T11:00:00Z&to=2026-12-02T10:00:00Z", "?from=2026-12-02T01:00:00Z&to=2026-12-02T11:00:00Z"} {
		if code := send(t, pool, signer, http.MethodGet, "/api/v1/prints/footage/"+h2c+"/index.m3u8"+bad, "", nil); code != 422 {
			t.Errorf("%s: %d", bad, code)
		}
	}
	// An open range more than 6 hours long closes at from + 6 hours, not a 422 on a reload.
	if code := send(t, pool, signer, http.MethodGet, "/api/v1/prints/footage/"+h2c+
		"/index.m3u8?from=2026-12-02T09:00:00Z", "", &body); code != 200 ||
		!strings.Contains(body, "VOD") || !strings.HasSuffix(body, "#EXT-X-ENDLIST\n") {
		t.Fatal(code, body)
	}
	var got Footage
	send(t, pool, signer, http.MethodGet, "/api/v1/prints/footage/"+h2c+
		"?from=2026-12-02T09:00:00Z&to=2026-12-02T13:00:00Z", "", &got)
	if len(got.Spans) != 1 || !got.Spans[0].From.Equal(time.Date(2026, 12, 2, 9, 59, 0, 0, time.UTC)) {
		t.Fatalf("%+v", got)
	}
}

func TestAProducedVideoIsFrozenOnceAndADeleteHidesIt(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	// A chunked request with no body has no length; it is the default bounds, as an empty one.
	mux := http.NewServeMux()
	for _, route := range Public(pool, nil, nil)[Area] {
		mux.Handle(route.Pattern, route.Handler)
	}
	chunked := httptest.NewRequest(http.MethodPost, listPath+"/"+done+"/video", strings.NewReader(""))
	chunked.ContentLength = -1
	answer := httptest.NewRecorder()
	mux.ServeHTTP(answer, chunked)
	if answer.Code != 200 {
		t.Fatal(answer.Code, answer.Body.String())
	}
	var rec Recording
	if code := send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", "", &rec); code != 200 {
		t.Fatal(code)
	}
	if rec.FrozenAt == nil || !rec.VideoFrom.Equal(time.Date(2026, 12, 2, 9, 59, 30, 0, time.UTC)) ||
		!rec.VideoTo.Equal(time.Date(2026, 12, 2, 12, 1, 0, 0, time.UTC)) {
		t.Fatalf("%+v", rec)
	}
	events := func() (n int, last string) {
		_ = pool.QueryRow(t.Context(), `SELECT count(*), coalesce(max(payload::text), '') FROM events
			WHERE kind = 'print.video.produced'`).Scan(&n, &last)
		return
	}
	if n, last := events(); n != 1 || !strings.Contains(last, `"segments": 1823`) {
		t.Fatalf("%d %s", n, last)
	}
	// Again, with no bounds or the same: nothing more.
	send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", "", nil)
	send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video",
		`{"from":"2026-12-02T09:59:30Z","to":"2026-12-02T12:01:00Z"}`, nil)
	if n, _ := events(); n != 1 {
		t.Fatalf("%d events", n)
	}
	// A cut by hand moves it.
	send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", `{"from":"2026-12-02T10:30:00Z"}`, &rec)
	if !rec.VideoFrom.Equal(time.Date(2026, 12, 2, 10, 30, 0, 0, time.UTC)) {
		t.Fatalf("%+v", rec)
	}
	if n, _ := events(); n != 2 {
		t.Fatalf("%d events", n)
	}
	if code := send(t, pool, nil, http.MethodPost, listPath+"/"+open+"/video", "", nil); code != 409 {
		t.Errorf("a print still running: %d", code)
	}
	for _, body := range []string{`{"from":"2026-12-02T08:59:59Z"}`, `{"to":"2026-12-02T13:00:01Z"}`} {
		if code := send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", body, nil); code != 422 {
			t.Errorf("bounds over an hour past the print, %s: %d", body, code)
		}
	}
	if code := send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", `{"nope":1}`, nil); code != 422 {
		t.Errorf("a bad body: %d", code)
	}
	for range 2 {
		if code := send(t, pool, nil, http.MethodDelete, listPath+"/"+done, "", nil); code != 204 {
			t.Fatalf("delete: %d", code)
		}
	}
	if code := call(t, pool, listPath+"/"+done, nil); code != 404 {
		t.Errorf("a deleted recording: %d", code)
	}
	if code := send(t, pool, nil, http.MethodDelete, listPath+"/"+other, "", nil); code != 404 {
		t.Errorf("an unknown recording: %d", code)
	}
}

// A lead or tail row that is no number of seconds is the default, a JSON null among them.
func TestALeadOrTailRowThisVersionRefusesIsTheDefault(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	for _, bad := range []string{"null", `"0"`, "1.5", "-1", "3601"} {
		if _, err := pool.Exec(t.Context(), `INSERT INTO settings (name, value) VALUES ($1, $3::jsonb), ($2, $3::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, SettingLead, SettingTail, bad); err != nil {
			t.Fatal(err)
		}
		var body string
		send(t, pool, &fakeSigner{}, http.MethodGet, listPath+"/"+done+"/index.m3u8", "", &body)
		if !strings.Contains(body, "/095928.mp4") || strings.Contains(body, "/095924.mp4") ||
			!strings.Contains(body, "/120056.mp4") || strings.Contains(body, "/120100.mp4") {
			t.Errorf("%s moved the video's edges", bad)
		}
	}
}

type brokenSigner struct{}

func (brokenSigner) Sign(context.Context, []string) ([]string, error) {
	return nil, errors.New("the bucket's key AKIA123 was refused")
}

// Footage that could not be signed is a 503 to try again, never a playlist with no segments,
// and the recorders' error stays in the log.
func TestFootageThatIsNotSignedIsNoPlaylist(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	var body string
	if code := send(t, pool, brokenSigner{}, http.MethodGet, listPath+"/"+done+"/index.m3u8", "", &body); code != http.StatusServiceUnavailable ||
		!strings.Contains(body, `"footage_unsigned"`) || strings.Contains(body, "EXTM3U") || strings.Contains(body, "AKIA") {
		t.Fatal(code, body)
	}
}

// A cut that is refused leaves the produced video as it is, with no event.
func TestARefusedCutKeepsTheProducedVideo(t *testing.T) {
	pool := seed(t)
	footageSeed(t, pool)
	var made, after Recording
	if code := send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", "", &made); code != http.StatusOK {
		t.Fatal(code)
	}
	for _, body := range []string{
		`{"from":"2026-12-02T11:00:00Z","to":"2026-12-02T11:00:00Z"}`,
		`{"from":"2026-12-02T11:00:00Z","to":"2026-12-02T10:30:00Z"}`,
		`{"from":"2026-11-01T00:00:00Z"}`,
		`{"from":"yesterday"}`,
	} {
		if code := send(t, pool, nil, http.MethodPost, listPath+"/"+done+"/video", body, nil); code != http.StatusUnprocessableEntity {
			t.Errorf("%s: %d", body, code)
		}
	}
	if call(t, pool, listPath+"/"+done, &after); !after.VideoFrom.Equal(*made.VideoFrom) || !after.VideoTo.Equal(*made.VideoTo) {
		t.Errorf("the video moved from %s-%s to %s-%s", made.VideoFrom, made.VideoTo, after.VideoFrom, after.VideoTo)
	}
	var events int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM events WHERE kind = 'print.video.produced'`).Scan(&events); err != nil || events != 1 {
		t.Errorf("%d events, %v", events, err)
	}
}
