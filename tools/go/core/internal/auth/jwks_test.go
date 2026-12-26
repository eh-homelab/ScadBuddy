package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// jwksServer is a TLS server that http.DefaultTransport trusts while the test runs, as the
// real JWKS read has no other way in, and the requests it got.
func jwksServer(t *testing.T, h http.HandlerFunc) (*httptest.Server, func() []*http.Request) {
	t.Helper()
	var mu sync.Mutex
	var got []*http.Request
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, r)
		mu.Unlock()
		h(w, r)
	}))
	t.Cleanup(srv.Close)
	old := http.DefaultTransport
	http.DefaultTransport = srv.Client().Transport
	t.Cleanup(func() { http.DefaultTransport = old })
	return srv, func() []*http.Request {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(got)
	}
}

// The JWKS is what a person's identity is checked with, so its read takes a whole answer of
// the URL in the settings, over https, or nothing.
func TestTheJWKSReadTakesOneWholeAnswer(t *testing.T) {
	for _, c := range []struct {
		name, path, refused string
		size                int
	}{
		{name: "an answer", path: "/keys", size: 10},
		{name: "an answer of the largest size", path: "/keys", size: jwksMaxBytes},
		{name: "a larger answer", path: "/keys", size: jwksMaxBytes + 1, refused: "too large"},
		{name: "an error page", path: "/gone", refused: "HTTP 404"},
		{name: "a redirect", path: "/moved", refused: "HTTP 302"},
	} {
		t.Run(c.name, func(t *testing.T) {
			body := strings.Repeat("k", c.size)
			srv, requests := jwksServer(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/keys":
					_, _ = w.Write([]byte(body))
				case "/moved":
					http.Redirect(w, r, "/keys", http.StatusFound)
				default:
					http.NotFound(w, r)
				}
			})
			got, err := fetchJWKS(context.Background(), srv.URL+c.path)
			if c.refused != "" {
				if err == nil || !strings.Contains(err.Error(), c.refused) || got != nil {
					t.Fatalf("%d bytes, %v; want an error with %q and no bytes", len(got), err, c.refused)
				}
			} else if err != nil || string(got) != body {
				t.Fatalf("%d bytes, %v; want the %d sent", len(got), err, len(body))
			}
			// One request: a redirect is not followed.
			if rs := requests(); len(rs) != 1 || rs[0].URL.Path != c.path || rs[0].UserAgent() != jwksUserAgent {
				t.Fatalf("requests %v", rs)
			}
		})
	}
}

// Keys read over plain http could be anyone's: the URL is refused before a request is sent.
func TestTheJWKSIsNotReadOverPlainHTTP(t *testing.T) {
	var asked atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { asked.Store(true) }))
	defer srv.Close()
	if got, err := fetchJWKS(context.Background(), srv.URL); err == nil || !strings.Contains(err.Error(), "https") || got != nil {
		t.Errorf("%q, %v; want a refusal that names https", got, err)
	}
	if asked.Load() {
		t.Error("the server was asked")
	}
}

// With no Fetch set, as NewFrontDoor leaves it, the check reads the settings' URL: a live
// header is its person, and a JWKS that stops answering keeps the keys it gave.
func TestTheFrontDoorReadsTheSettingsJWKS(t *testing.T) {
	v := loadFrontDoor(t)
	var down atomic.Bool
	srv, requests := jwksServer(t, func(w http.ResponseWriter, _ *http.Request) {
		if down.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = w.Write(v.JWKS)
	})
	s := v.Settings.settings()
	s.JWKSURL = srv.URL
	now := time.Now()
	f := &FrontDoor{
		Settings: func(context.Context) (FrontDoorSettings, error) { return s, nil },
		Now:      func() time.Time { return now },
	}
	if c, err := f.Resolve(context.Background(), v.Live, "10.0.0.1"); err != nil || c == nil || c.SessionKind != SessionFrontDoor {
		t.Fatalf("caller %+v, %v", c, err)
	}
	down.Store(true)
	now = now.Add(jwksTTL)
	if c, err := f.Resolve(context.Background(), v.Live, "10.0.0.1"); err != nil || c == nil {
		t.Fatalf("with the JWKS down: caller %+v, %v", c, err)
	}
	if n := len(requests()); n != 2 {
		t.Fatalf("%d reads, want one more after the keys' time", n)
	}
	// A front door that never read a key lets no one in.
	fresh := &FrontDoor{Settings: f.Settings}
	if c, err := fresh.Resolve(context.Background(), v.Live, "10.0.0.1"); err != nil || c != nil {
		t.Fatalf("with no keys: caller %+v, %v", c, err)
	}
}

// An entry with no email lists no one, so a token cannot match it, and an entry's email and
// principal are read past their case and spaces.
func TestFrontDoorPeopleEntries(t *testing.T) {
	got := FrontDoorPeople([]string{"", "=user:x#admin", " ", " Ana@Example.com = user:x#ana ", "bo@example.com", "bo@example.com="}, "h.example")
	want := map[string]string{"ana@example.com": "user:x#ana", "bo@example.com": "user:h.example#bo@example.com"}
	if len(got) != len(want) {
		t.Errorf("people %v, want %v", got, want)
	}
	for email, principal := range want {
		if got[email] != principal {
			t.Errorf("%s is %q, want %q", email, got[email], principal)
		}
	}
}

// A key the check cannot read is left out, and the keys beside it stay.
func TestAKeyThatDoesNotReadIsLeftOut(t *testing.T) {
	const x, y = "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0"
	doc := `{"keys":[
		{"kty":"EC","crv":"P-256","kid":"good","x":"` + x + `","y":"` + y + `"},
		{"kty":"EC","crv":"P-256","kid":"not-base64","x":"!` + x[1:] + `","y":"` + y + `"},
		{"kty":"EC","crv":"P-256","kid":"short","x":"AAAA","y":"` + y + `"},
		{"kty":"EC","crv":"P-256","kid":"off-the-curve","x":"` + y + `","y":"` + x + `"},
		{"kty":"EC","crv":"P-256","kid":"encryption","use":"enc","x":"` + x + `","y":"` + y + `"},
		{"kty":"EC","crv":"P-256","kid":7,"x":"` + x + `","y":"` + y + `"}
	]}`
	keys, err := FrontDoorKeys([]byte(doc))
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for id := range keys {
		ids = append(ids, id)
	}
	if !slices.Equal(ids, []string{"good"}) {
		t.Errorf("keys %v, want the good one", ids)
	}
	if keys, err := FrontDoorKeys([]byte(`<html>`)); err == nil || keys != nil {
		t.Errorf("a page that is no JSON: %v, %v; want an error", keys, err)
	}
}
