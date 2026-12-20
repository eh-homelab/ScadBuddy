package devices

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha512"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// keyed is a device paired with a key, as the app pairs since #10853.
type keyed struct {
	paired
	key     *ecdsa.PrivateKey
	hardCap string
}

func newKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func spki(t *testing.T, k *ecdsa.PrivateKey) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(&k.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(der)
}

// claimWith claims a new code of who's with the public key text (none when "").
func (h *harness) claimWith(who, publicKey string) answer {
	h.t.Helper()
	made := h.do("POST", "/api/v1/devices/pairings", who, "")
	expectStatus(h.t, made, 200)
	url := made.body["code_url"].(string)
	body := `{"name":"Pixel","capabilities":["nfc.read"]`
	if publicKey != "" {
		body += `,"public_key":"` + publicKey + `"`
	}
	return h.do("POST", url[strings.Index(url, "/api/"):], "", body+"}")
}

func (h *harness) pairKeyed(who string) keyed {
	h.t.Helper()
	k := newKey(h.t)
	got := h.claimWith(who, spki(h.t, k))
	expectStatus(h.t, got, 200)
	expect(h.t, got.body["renewable"], any(true))
	return keyed{paired: paired{id: got.body["device_id"].(string), token: got.body["token"].(string)}, key: k,
		hardCap: got.body["hard_cap_at"].(string)}
}

func sign(t *testing.T, k *ecdsa.PrivateKey, device, challenge string) string {
	t.Helper()
	sum := sha512.Sum384(RenewalMessage(device, challenge))
	sig, err := ecdsa.SignASN1(rand.Reader, k, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(sig)
}

func (h *harness) challenge(token string) answer {
	h.t.Helper()
	return h.do("POST", "/api/v1/devices/renewal-challenge", token, "")
}

func (h *harness) renewWith(token, challenge, signature string) answer {
	h.t.Helper()
	return h.do("POST", "/api/v1/devices/renewal", token, `{"challenge":"`+challenge+`","signature":"`+signature+`"}`)
}

// renew asks for a challenge with d's token, signs it with k and sends it back.
func (h *harness) renew(d keyed, k *ecdsa.PrivateKey) answer {
	h.t.Helper()
	c := h.challenge(d.token)
	expectStatus(h.t, c, 200)
	ch := c.body["challenge"].(string)
	return h.renewWith(d.token, ch, sign(h.t, k, d.id, ch))
}

// The issue's case: the phone sat behind for longer than the idle hour. Its token is dead, and
// a signed challenge gives it a new one with the same hard cap; the old token stays dead.
func TestRenewAfterTheIdleHour(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pairKeyed("")
	h.clock.add(3 * time.Hour)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 401)
	got := h.renew(d, d.key)
	expectStatus(t, got, 200)
	fresh := got.body["token"].(string)
	if !strings.HasPrefix(fresh, TokenPrefix) || fresh == d.token {
		t.Fatalf("token %q", fresh)
	}
	expect(t, got.body["hard_cap_at"], any(d.hardCap))
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", fresh, ""), 204)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 401)
	expect(t, h.count(`SELECT count(*) FROM device_renewals WHERE device_id = $1::uuid AND outcome = 'renewed'
		AND new_token_hash = sha256(convert_to($2, 'UTF8'))`, d.id, fresh), 1)
	// The new token idles out as any token does.
	h.clock.add(61 * time.Minute)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", fresh, ""), 401)
}

// A request of a token waits for a renewal that holds the device's row, as renewable takes it,
// and then finds the token the renewal stopped: Authenticate locks the device's row before the
// token's, the order a renewal locks them in, so the two never deadlock.
func TestARequestWaitingOnARenewalFindsItsTokenStopped(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	ctx := context.Background()
	renewal, err := h.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = renewal.Rollback(ctx) }()
	if _, err := renewal.Exec(ctx, `SELECT 1 FROM devices WHERE id = $1::uuid FOR NO KEY UPDATE`, d.id); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := h.store.Authenticate(ctx, "Bearer "+d.token)
		done <- err
	}()
	waiting := false
	for range 100 {
		var n int
		if err := h.pool.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'
			AND query LIKE '%UPDATE devices d SET last_seen_at%'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if waiting = n > 0; waiting {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !waiting {
		t.Fatal("the request did not wait for the device's row")
	}
	if _, err := renewal.Exec(ctx, `UPDATE device_tokens SET expires_at = $2 WHERE device_id = $1::uuid`,
		d.id, h.clock.now()); err != nil {
		t.Fatal(err)
	}
	if err := renewal.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("got %v, want ErrUnauthorized", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the request did not end after the renewal committed")
	}
}

// A token that is still live may renew too (the app renews when it is near its expiry); the
// old one stops at once, so a device has one live token.
func TestRenewALiveTokenStopsIt(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pairKeyed("")
	got := h.renew(d, d.key)
	expectStatus(t, got, 200)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 401)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", got.body["token"].(string), ""), 204)
	// A renewal whose answer was lost: the app tries again with the token it holds, and the
	// token it never got stops too.
	again := h.renew(d, d.key)
	expectStatus(t, again, 200)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", got.body["token"].(string), ""), 401)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", again.body["token"].(string), ""), 204)
}

// A challenge is spent by its first try: a replay, a second try after a bad signature, and a
// challenge past ChallengeTTL are refused, and none gives a token.
func TestRenewalChallengeIsSingleUse(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pairKeyed("")
	c := h.challenge(d.token)
	expectStatus(t, c, 200)
	ch := c.body["challenge"].(string)
	bad := h.renewWith(d.token, ch, sign(t, newKey(t), d.id, ch))
	expectStatus(t, bad, 401)
	expect(t, bad.body["reason"], any("renewal_refused"))
	gone := h.renewWith(d.token, ch, sign(t, d.key, d.id, ch))
	expectStatus(t, gone, 410)
	expect(t, gone.body["reason"], any("challenge_gone"))

	c = h.challenge(d.token)
	ch = c.body["challenge"].(string)
	signed := sign(t, d.key, d.id, ch)
	expectStatus(t, h.renewWith(d.token, ch, signed), 200)
	expectStatus(t, h.renewWith(d.token, ch, signed), 410)

	c = h.challenge(d.token)
	ch = c.body["challenge"].(string)
	h.clock.add(ChallengeTTL)
	expectStatus(t, h.renewWith(d.token, ch, sign(t, d.key, d.id, ch)), 410)
	expect(t, h.count(`SELECT count(*) FROM device_renewals WHERE device_id = $1::uuid AND outcome = 'refused'`, d.id), 2)
	expect(t, h.count(`SELECT count(*) FROM device_renewals WHERE device_id = $1::uuid AND outcome = 'renewed'`, d.id), 1)
}

// A challenge is bound to its device and its token: another device's token cannot spend it,
// and a signature over another device's id does not verify.
func TestRenewalChallengeIsBoundToItsDevice(t *testing.T) {
	h := newHarness(t, auth.Off)
	a, b := h.pairKeyed(""), h.pairKeyed("")
	c := h.challenge(a.token)
	ch := c.body["challenge"].(string)
	expectStatus(t, h.renewWith(b.token, ch, sign(t, b.key, b.id, ch)), 401)
	got := h.renewWith(a.token, ch, sign(t, a.key, b.id, ch))
	expectStatus(t, got, 401)
	expect(t, got.body["reason"], any("renewal_refused"))
}

// A renewal never moves the hard cap: near it the new token ends at the cap, and past it the
// token cannot ask for a challenge.
func TestRenewalKeepsTheHardCap(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pairKeyed("")
	h.clock.add(DefaultHardCap - 10*time.Minute)
	got := h.renew(d, d.key)
	expectStatus(t, got, 200)
	expect(t, got.body["hard_cap_at"], any(d.hardCap))
	expect(t, got.body["expires_at"], any(d.hardCap))
	h.clock.add(10 * time.Minute)
	fresh := keyed{paired: paired{id: d.id, token: got.body["token"].(string)}, key: d.key}
	expectStatus(t, h.challenge(fresh.token), 401)
	expectStatus(t, h.challenge(d.token), 401)
}

// A revoked device cannot renew, with any of its tokens.
func TestRevokedDeviceCannotRenew(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pairKeyed("")
	c := h.challenge(d.token)
	expectStatus(t, c, 200)
	expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, "", ""), 204)
	expectStatus(t, h.challenge(d.token), 401)
	ch := c.body["challenge"].(string)
	expectStatus(t, h.renewWith(d.token, ch, sign(t, d.key, d.id, ch)), 401)
	expectStatus(t, h.challenge(TokenPrefix+strings.Repeat("A", 43)), 401)
	expectStatus(t, h.challenge(""), 401)
}

// An app that sent no key pairs as before; its token cannot renew.
func TestPairedWithoutAKeyCannotRenew(t *testing.T) {
	h := newHarness(t, auth.Off)
	got := h.claimWith("", "")
	expectStatus(t, got, 200)
	expect(t, got.body["renewable"], any(false))
	c := h.challenge(got.body["token"].(string))
	expectStatus(t, c, 403)
	expect(t, c.body["reason"], any("no_renewal_key"))
}

// A key that is not an ECDSA P-384 SubjectPublicKeyInfo is a 422, and the code is not spent.
func TestClaimRefusesABadKey(t *testing.T) {
	h := newHarness(t, auth.Off)
	p256, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKIXPublicKey(&p256.PublicKey)
	made := h.do("POST", "/api/v1/devices/pairings", "", "")
	url := made.body["code_url"].(string)
	path := url[strings.Index(url, "/api/"):]
	for _, key := range []string{base64.StdEncoding.EncodeToString(der), "bm90IGEga2V5", "%%%"} {
		got := h.do("POST", path, "", `{"name":"Pixel","capabilities":["nfc.read"],"public_key":"`+key+`"}`)
		expectStatus(t, got, 422)
	}
	expect(t, h.count(`SELECT count(*) FROM devices`), 0)
	got := h.do("POST", path, "", `{"name":"Pixel","capabilities":["nfc.read"],"public_key":"`+spki(t, newKey(t))+`"}`)
	expectStatus(t, got, 200)
}

// A token may ask for ChallengesPerHour challenges in an hour; the next is 429, with a
// Retry-After that ends when the oldest of them leaves the hour. Another device's token is not
// counted.
func TestRenewalChallengesAreRateLimited(t *testing.T) {
	h := newHarness(t, auth.Off)
	d, other := h.pairKeyed(""), h.pairKeyed("")
	for range ChallengesPerHour {
		expectStatus(t, h.challenge(d.token), 200)
		h.clock.add(time.Minute)
	}
	got := h.challenge(d.token)
	expectStatus(t, got, 429)
	expect(t, got.body["reason"], any("renewal_rate_limited"))
	expect(t, got.header.Get("Retry-After"), strconv.Itoa(int((time.Hour-time.Duration(ChallengesPerHour)*time.Minute)/time.Second)))
	expectStatus(t, h.challenge(other.token), 200)
	h.clock.add(time.Hour - time.Duration(ChallengesPerHour)*time.Minute + time.Second)
	expectStatus(t, h.challenge(d.token), 200)
}

func TestRetryAfterIsAtLeastASecond(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	expect(t, retryAfter(now.Add(-time.Hour+1500*time.Millisecond), now), 2)
	expect(t, retryAfter(now.Add(-time.Hour), now), 1)
	expect(t, retryAfter(now, now), 3600)
}

// The signature format both sides agree on: a P-384 key's SubjectPublicKeyInfo and an ASN.1
// signature over SHA-384 of RenewalMessage. The app's test
// (app/ScadBuddy.Tests/DeviceProtocolTests.cs RenewalVectorVerifies) checks the same vector.
func TestRenewalSignatureVector(t *testing.T) {
	const (
		key       = "MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAEI2sIyd/avmR4ILiLUJ2Ap/TQnZoNuJcq2TlVG750fouGjHtRN6cQlNCNpCz5oN0dtW4aqaqC1E9VvPfcH/MCvysGNbeMYMTKEmXUp2lL70x/Enzbt0CZJ3BrqWbUNQON"
		device    = "6f1c2a8e-3b4d-4c5e-8f9a-0b1c2d3e4f50"
		challenge = "q2Vv7mJ0pXz3sYt9bN1cD4eF6gH8iK0lM2nO4pQ6rS8"
		signature = "MGYCMQCPzDvfuLptqmgDloLYwy0xlzlMzXGEopn9yhTgza7LKqCNFsw4Q2E6U+YitoQBlf4CMQCbrOrYZ7Bbb8K99B1QZUD9GZDbFWl7zpzAPe1ALf7HAhVnWUF5uRPmSo6YRppuzas="
	)
	der, err := publicKey(key)
	if err != nil {
		t.Fatal(err)
	}
	sig, _ := base64.StdEncoding.DecodeString(signature)
	if !verified(der, device, challenge, sig) {
		t.Fatal("the vector does not verify")
	}
	if verified(der, device, challenge[1:]+"A", sig) {
		t.Fatal("another challenge verifies")
	}
	expect(t, string(RenewalMessage(device, challenge)), RenewalDomain+"\n"+device+"\n"+challenge)
}

// A core that starts before the API has applied RenewalMigration pairs a keyed app without its
// key and answers the renewal routes 503; once it is applied, a new pairing keeps the key.
func TestRenewalBeforeTheMigration(t *testing.T) {
	pool, rest := testdb.Migrated(t, RenewalMigration)
	h := newHarnessOn(t, auth.Off, pool)
	got := h.claimWith("", spki(t, newKey(t)))
	expectStatus(t, got, 200)
	expect(t, got.body["renewable"], any(false))
	c := h.challenge(got.body["token"].(string))
	expectStatus(t, c, 503)
	expect(t, c.body["reason"], any("renewal_unavailable"))
	rest()
	expectStatus(t, h.challenge(got.body["token"].(string)), 403)
	d := h.pairKeyed("")
	expectStatus(t, h.renew(d, d.key), 200)
}
