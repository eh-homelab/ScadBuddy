package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

type frontDoorVectors struct {
	JWKS     json.RawMessage `json:"jwks"`
	KeyIDs   []string        `json:"key_ids"`
	Settings vectorSettings  `json:"settings"`
	Live     string          `json:"live"`
	Cases    []struct {
		Name, Token, Reason string
		Settings            vectorSettings
		Now                 int64
		Principal, Email    *string
	}
}

type vectorSettings struct {
	Enabled                   bool
	Issuer, Audience, JWKSURL *string
	People                    []string
}

func (v vectorSettings) settings() FrontDoorSettings {
	text := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	return FrontDoorSettings{Enabled: v.Enabled, Issuer: text(v.Issuer), Audience: text(v.Audience),
		JWKSURL: text(v.JWKSURL), People: v.People}
}

func (v *vectorSettings) UnmarshalJSON(raw []byte) error {
	var s struct {
		Enabled  bool     `json:"enabled"`
		Issuer   *string  `json:"issuer"`
		Audience *string  `json:"audience"`
		JWKSURL  *string  `json:"jwks_url"`
		People   []string `json:"people"`
	}
	if err := json.Unmarshal(raw, &s); err != nil {
		return err
	}
	*v = vectorSettings{s.Enabled, s.Issuer, s.Audience, s.JWKSURL, s.People}
	return nil
}

func loadFrontDoor(t *testing.T) frontDoorVectors {
	t.Helper()
	var doc struct {
		FrontDoor frontDoorVectors `json:"front_door"`
	}
	raw := readVectorFile(t)
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.FrontDoor.Cases) == 0 {
		t.Fatal("the vectors hold no front_door cases")
	}
	return doc.FrontDoor
}

// vectorFrontDoor is the check over the vectors' settings and JWKS, as the Python test's
// vector_front_door.
func vectorFrontDoor(t *testing.T) *FrontDoor {
	v := loadFrontDoor(t)
	return &FrontDoor{
		Settings: func(context.Context) (FrontDoorSettings, error) { return v.Settings.settings(), nil },
		Fetch:    func(context.Context, string) ([]byte, error) { return v.JWKS, nil },
	}
}

func TestFrontDoorVectors(t *testing.T) {
	v := loadFrontDoor(t)
	keys, err := FrontDoorKeys(v.JWKS)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for id := range keys {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	if !slices.Equal(ids, v.KeyIDs) {
		t.Fatalf("key ids %v, want %v", ids, v.KeyIDs)
	}
	for _, c := range v.Cases {
		got, reason := VerifyFrontDoor(c.Token, c.Settings.settings(), keys, time.Unix(c.Now, 0))
		if reason != c.Reason {
			t.Errorf("%s: reason %q, want %q", c.Name, reason, c.Reason)
		}
		switch {
		case c.Principal == nil && got != nil:
			t.Errorf("%s: %+v, want none", c.Name, got)
		case c.Principal != nil && (got == nil || got.Principal != *c.Principal || got.Email != *c.Email):
			t.Errorf("%s: %+v, want %s %s", c.Name, got, *c.Principal, *c.Email)
		}
	}
}

// A verified header is a person signed in themselves, who passes the person class and every
// hand-written check that uses SignedIn; with the setting off it is no one.
func TestAFrontDoorCallerIsAPersonSignedIn(t *testing.T) {
	v := loadFrontDoor(t)
	f := vectorFrontDoor(t)
	c, err := f.Resolve(context.Background(), v.Live, "10.0.0.1")
	if err != nil || c == nil {
		t.Fatalf("resolve: %v %v", c, err)
	}
	if c.Kind != KindPerson || c.SessionKind != SessionFrontDoor || c.Principal != "user:break-glass#break-glass" ||
		c.SessionID != "" {
		t.Fatalf("caller %+v", c)
	}
	if !c.SignedIn() {
		t.Fatal("a front-door caller is not signed in")
	}
	if reason := WouldRefuse("person", *c, true, true, "POST", nil); reason != "" {
		t.Fatalf("person class: %q", reason)
	}
	if reason := WouldRefuse(TranscriptsClass, *c, true, true, "GET", nil); reason != "" {
		t.Fatalf("transcripts class: %q", reason)
	}
	off := v.Settings.settings()
	off.Enabled = false
	f.Settings = func(context.Context) (FrontDoorSettings, error) { return off, nil }
	if c, _ := f.Resolve(context.Background(), v.Live, "10.0.0.1"); c != nil {
		t.Fatalf("setting off: %+v", c)
	}
}

// A refused header is logged once per source in frontDoorLogInterval, never with the token.
func TestARefusedHeaderIsLoggedOncePerSource(t *testing.T) {
	v := loadFrontDoor(t)
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	defer slog.SetDefault(old)
	f := vectorFrontDoor(t)
	forged := v.Live[:len(v.Live)-6] + "AAAAAA"
	for _, source := range []string{"10.0.0.1", "10.0.0.1", "10.0.0.2"} {
		if c, _ := f.Resolve(context.Background(), forged, source); c != nil {
			t.Fatalf("a forged header passed: %+v", c)
		}
	}
	if n := strings.Count(buf.String(), "refused a front-door identity header"); n != 2 {
		t.Fatalf("logged %d times, want once per source:\n%s", n, buf.String())
	}
	if strings.Contains(buf.String(), forged[:20]) {
		t.Fatal("the log holds the token")
	}
}

// An unknown key id reads the JWKS again, at most every jwksRefetchMin; a failed read keeps
// the keys it had.
func TestTheJWKSIsReadAgainForAnUnknownKey(t *testing.T) {
	v := loadFrontDoor(t)
	now := time.Unix(1_800_000_000, 0)
	reads := 0
	fail := false
	f := &FrontDoor{
		Settings: func(context.Context) (FrontDoorSettings, error) { return v.Settings.settings(), nil },
		Fetch: func(context.Context, string) ([]byte, error) {
			reads++
			if fail {
				return nil, errors.New("down")
			}
			return v.JWKS, nil
		},
		Now: func() time.Time { return now },
	}
	url := v.Settings.settings().JWKSURL
	if keys := f.keys(context.Background(), url, v.KeyIDs[0]); keys[v.KeyIDs[0]] == nil || reads != 1 {
		t.Fatalf("first read: %d", reads)
	}
	f.keys(context.Background(), url, v.KeyIDs[0])
	if reads != 1 {
		t.Fatalf("a known key read again: %d", reads)
	}
	f.keys(context.Background(), url, "unknown")
	if reads != 1 {
		t.Fatalf("read again within the minimum: %d", reads)
	}
	now = now.Add(jwksRefetchMin)
	fail = true
	if keys := f.keys(context.Background(), url, "unknown"); reads != 2 || keys[v.KeyIDs[0]] == nil {
		t.Fatalf("an unknown key: %d reads, keys %v", reads, keys)
	}
}

// The settings come from the settings table, each at its default with no row.
func TestFrontDoorSettingsFromTheTable(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	s, err := LoadFrontDoorSettings(ctx, pool)
	if err != nil || s.Ready() || s.Enabled {
		t.Fatalf("no rows: %+v %v", s, err)
	}
	for name, value := range map[string]string{
		"front_door_identity": `true`, "front_door_issuer": `"h.example"`, "front_door_audience": `"h.example"`,
		"front_door_jwks_url": `"https://a.example/jwks.json"`, "front_door_people": `["a@example.com"]`,
	} {
		if _, err := pool.Exec(ctx, `INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)`, name, value); err != nil {
			t.Fatal(err)
		}
	}
	s, err = LoadFrontDoorSettings(ctx, pool)
	if err != nil || !s.Ready() || s.Issuer != "h.example" || !slices.Equal(s.People, []string{"a@example.com"}) {
		t.Fatalf("rows: %+v %v", s, err)
	}
}

// The gate names the request's peer as the source of a refused header.
func TestTheGateNamesTheSource(t *testing.T) {
	v := loadFrontDoor(t)
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	defer slog.SetDefault(old)
	g := NewGate(&Resolver{FrontDoor: vectorFrontDoor(t)}, Off, nil)
	var got Caller
	h := g.Wrap(Route{Class: "api"}, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		got = CallerOf(r.Context())
	}))
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	req.RemoteAddr = "192.0.2.7:5555"
	req.Header.Set(FrontDoorHeader, v.Live)
	h.ServeHTTP(httptest.NewRecorder(), req)
	if got.SessionKind != SessionFrontDoor {
		t.Fatalf("caller %+v", got)
	}
	req.Header.Set(FrontDoorHeader, "forged")
	h.ServeHTTP(httptest.NewRecorder(), req)
	if got.Kind != KindAnonymous || !strings.Contains(buf.String(), "source=192.0.2.7") {
		t.Fatalf("caller %+v, log %s", got, buf.String())
	}
}

func readVectorFile(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile(vectorFile)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}
