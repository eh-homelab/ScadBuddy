package stillurl

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// vectorsPath is the backend's fixture, which Python's tests write.
const vectorsPath = "../../../../../backend/tests/fixtures/still-url-vectors.json"

type vectors struct {
	KEK   string `json:"kek"`
	Key   string `json:"key"`
	LifeS int64  `json:"life_s"`
	Good  []struct {
		Printer, Name, URL string
		Expiry             int64
	} `json:"good"`
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Good) == 0 {
		t.Fatal("no vectors")
	}
	return v
}

func TestSignMatchesTheVectors(t *testing.T) {
	v := load(t)
	raw, _ := hex.DecodeString(v.KEK)
	key := Key(seal.NewKEK(raw))
	if hex.EncodeToString(key) != v.Key {
		t.Fatalf("derived key %x, want %s", key, v.Key)
	}
	if v.LifeS != int64(Life/time.Second) {
		t.Fatalf("Python's life %d s, Go's %s", v.LifeS, Life)
	}
	for _, g := range v.Good {
		if got := SignAt(key, g.Printer, g.Name, time.Unix(g.Expiry, 0)); got != g.URL {
			t.Errorf("%s: %s, want %s", g.Name, got, g.URL)
		}
	}
}

// query is the expires and signature a signed URL carries.
func query(t *testing.T, signed string) (string, string) {
	t.Helper()
	u, err := url.Parse(signed)
	if err != nil {
		t.Fatal(err)
	}
	return u.Query().Get("expires"), u.Query().Get("signature")
}

func TestCheckTakesOnlyTheStillItSigns(t *testing.T) {
	now := time.Unix(1795000000, 0)
	keys := &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{7}, 32))}
	expires, signature := query(t, Sign(keys, "p", "n", now))
	if err := Check(keys, "p", "n", expires, signature, now); err != nil {
		t.Fatal(err)
	}
	refused := []struct {
		why                               string
		printer, name, expires, signature string
		at                                time.Time
		keys                              *seal.Keys
		want                              error
	}{
		{"another printer", "q", "n", expires, signature, now, keys, ErrBadMAC},
		{"another still", "p", "m", expires, signature, now, keys, ErrBadMAC},
		{"another key", "p", "n", expires, signature, now, &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{8}, 32))}, ErrBadMAC},
		{"no key", "p", "n", expires, signature, now, nil, ErrNoKey},
		{"expired", "p", "n", expires, signature, now.Add(Life), keys, ErrExpired},
		{"a later expiry", "p", "n", "1795001250", signature, now, keys, ErrBadMAC},
		{"too long", "p", "n", "1795009999", signature, now, keys, ErrTooLong},
		{"no signature", "p", "n", expires, "", now, keys, ErrMalformed},
		{"upper case", "p", "n", expires, "A" + signature[1:], now, keys, ErrMalformed},
		{"no expiry", "p", "n", "", signature, now, keys, ErrMalformed},
	}
	for _, c := range refused {
		if err := Check(c.keys, c.printer, c.name, c.expires, c.signature, c.at); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, want %v", c.why, err, c.want)
		}
	}
}

func TestARotationKeepsTheLastKeysURLs(t *testing.T) {
	now := time.Unix(1795000000, 0)
	old := seal.NewKEK(bytes.Repeat([]byte{1}, 32))
	expires, signature := query(t, Sign(&seal.Keys{Current: old}, "p", "n", now))
	rotated := &seal.Keys{Current: seal.NewKEK(bytes.Repeat([]byte{2}, 32)), Previous: old}
	if err := Check(rotated, "p", "n", expires, signature, now); err != nil {
		t.Fatal(err)
	}
}
