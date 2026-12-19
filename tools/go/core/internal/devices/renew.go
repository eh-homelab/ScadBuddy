package devices

// Token renewal (#10853; spec docs/superpowers/specs/2026-11-27-devices-design.md, "Token
// renewal", the owner's decision of 2026-12-19). At pairing the app may send the public half of
// an ECDSA P-384 key that the Android Keystore holds and never exports. When its token has gone
// idle (or is about to), the app asks for a challenge with that token, signs it with the key and
// gets a new token. A stolen token alone still dies after its idle hour: it can ask for a
// challenge, but not sign one. The pairing ends at its hard cap or a revoke, as before.

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha512"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// RenewalMigration adds devices.public_key and device_renewals. Until the API has applied
	// it, a claim stores no key (its answer says renewable false), and both renewal routes are
	// 503 renewal_unavailable.
	RenewalMigration = "20261219T1626Z_device_renewal"
	// ChallengeTTL is how long a renewal challenge may be signed and sent back.
	ChallengeTTL = 2 * time.Minute
	// ChallengesPerHour is how many challenges one token may ask for in an hour.
	ChallengesPerHour = 6
	// RenewalDomain starts the signed message, so a signature made for a renewal means
	// nothing anywhere else.
	RenewalDomain = "scadbuddy-device-renewal-v1"
	// publicKeyMax bounds the public key's base64 text: a P-384 SubjectPublicKeyInfo is 120
	// bytes, 160 characters.
	publicKeyMax = 200
	// signatureMax bounds the signature's base64 text: an ASN.1 P-384 signature is at most 104
	// bytes, 140 characters.
	signatureMax = 160
)

// challengePattern is a renewal challenge: 32 random bytes, base64url without padding.
var challengePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// RenewalMessage is the bytes a device signs with SHA-384 and its key: the domain, the device's
// id and the challenge, one per line, in UTF-8. The app's copy is
// app/ScadBuddy/DeviceProtocol.cs RenewalMessage.
func RenewalMessage(deviceID, challenge string) []byte {
	return []byte(RenewalDomain + "\n" + deviceID + "\n" + challenge)
}

// publicKey is the DER of a claim's public_key: standard base64 of an ECDSA P-384
// SubjectPublicKeyInfo. Anything else is an error.
func publicKey(text string) ([]byte, error) {
	der, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return nil, errors.New("public_key is standard base64")
	}
	key, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, errors.New("public_key is a SubjectPublicKeyInfo in DER")
	}
	ec, ok := key.(*ecdsa.PublicKey)
	if !ok || ec.Curve != elliptic.P384() {
		return nil, errors.New("public_key is an ECDSA P-384 key")
	}
	return der, nil
}

// verified says whether signature (ASN.1 DER) signs RenewalMessage(deviceID, challenge) under
// the stored SubjectPublicKeyInfo der.
func verified(der []byte, deviceID, challenge string, signature []byte) bool {
	key, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return false
	}
	ec, ok := key.(*ecdsa.PublicKey)
	if !ok || ec.Curve != elliptic.P384() {
		return false
	}
	sum := sha512.Sum384(RenewalMessage(deviceID, challenge))
	return ecdsa.VerifyASN1(ec, sum[:], signature)
}

// Challenge is the answer to POST /api/v1/devices/renewal-challenge.
type Challenge struct {
	Challenge string    `json:"challenge"`
	ExpiresAt crud.Time `json:"expires_at"`
}

// Renewed is the answer to POST /api/v1/devices/renewal. The token is shown once.
type Renewed struct {
	Token     string    `json:"token"`
	ExpiresAt crud.Time `json:"expires_at"`
	HardCapAt crud.Time `json:"hard_cap_at"`
}

func renewalUnavailable() error {
	return httpx.WithReason(http.StatusServiceUnavailable, "Token renewal waits for the API's database migration.",
		"renewal_unavailable")
}

// renewable locks and reads the device of a token that may renew: not revoked, of a device not
// revoked, and before its hard cap, whether or not it has gone idle. The device's row is locked
// first, as a revoke locks it, so a renewal and a revoke never both go through.
func renewable(ctx context.Context, tx pgx.Tx, tokenHash []byte, now time.Time) (id string, key []byte, hardCap time.Time, err error) {
	err = tx.QueryRow(ctx, `SELECT device_id::text FROM device_tokens WHERE token_hash = $1`, tokenHash).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, time.Time{}, ErrUnauthorized
	}
	if err != nil {
		return "", nil, time.Time{}, err
	}
	err = tx.QueryRow(ctx, `SELECT public_key FROM devices WHERE id = $1::uuid AND revoked_at IS NULL
		FOR NO KEY UPDATE`, id).Scan(&key)
	if err == nil {
		err = tx.QueryRow(ctx, `SELECT hard_cap_at FROM device_tokens WHERE token_hash = $1 AND revoked_at IS NULL
			AND hard_cap_at > $2 FOR UPDATE`, tokenHash, now).Scan(&hardCap)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil, time.Time{}, ErrUnauthorized
	}
	if err != nil {
		return "", nil, time.Time{}, err
	}
	if key == nil {
		return "", nil, time.Time{}, httpx.WithReason(http.StatusForbidden,
			"This device registered no key when it was paired, so its token cannot be renewed. Pair it again.",
			"no_renewal_key")
	}
	return id, key, hardCap, nil
}

// renewalChallenge is POST /api/v1/devices/renewal-challenge with the device's token, which may
// have gone idle: a single-use challenge, bound to the device and to that token, that expires
// in ChallengeTTL. A token may ask for at most ChallengesPerHour in an hour (429).
func (s *Store) renewalChallenge(r *http.Request) (any, error) {
	token := bearer(r.Header.Get("Authorization"))
	if token == "" {
		return nil, unauthorized(ErrUnauthorized)
	}
	ctx := r.Context()
	applied, err := MigrationApplied(ctx, s.Pool, RenewalMigration)
	if err != nil {
		return nil, err
	}
	if !applied {
		return nil, renewalUnavailable()
	}
	now := s.now()
	tokenHash := hash(token)
	challenge, challengeHash := secret(32)
	expires := now.Add(ChallengeTTL)
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		id, _, _, err := renewable(ctx, tx, tokenHash, now)
		if err != nil {
			return err
		}
		// The hour's challenges of this token, newest first. With ChallengesPerHour of them, the
		// next is allowed once the oldest of those leaves the hour.
		rows, err := tx.Query(ctx, `SELECT created_at FROM device_renewals WHERE token_hash = $1 AND created_at > $2
			ORDER BY created_at DESC LIMIT $3`, tokenHash, now.Add(-time.Hour), ChallengesPerHour)
		if err != nil {
			return err
		}
		recent, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
		if err != nil {
			return err
		}
		if len(recent) >= ChallengesPerHour {
			p := httpx.WithReason(http.StatusTooManyRequests, "This device asked for too many renewals. Try again later.",
				"renewal_rate_limited")
			p.Headers = map[string]string{"Retry-After": strconv.Itoa(retryAfter(recent[len(recent)-1], now))}
			return p
		}
		// A record older than the hard cap names tokens that can no longer be used.
		if _, err := tx.Exec(ctx, `DELETE FROM device_renewals WHERE device_id = $1::uuid AND created_at < $2`,
			id, now.Add(-s.HardCap)); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO device_renewals (challenge_hash, device_id, token_hash, created_at, expires_at)
			VALUES ($1, $2, $3, $4, $5)`, challengeHash, id, tokenHash, now, expires)
		return err
	})
	if err != nil {
		return nil, unauthorized(err)
	}
	return Challenge{Challenge: challenge, ExpiresAt: crud.Time(expires)}, nil
}

// renew is POST /api/v1/devices/renewal {challenge, signature} with the token the challenge was
// asked with. The challenge is spent by the first try, whatever its outcome: one that is spent
// or expired is 410 challenge_gone, an unknown one or a signature that does not verify 401
// renewal_refused. On success every other token of the device stops at once, and the new
// token keeps the hard cap of the one it replaces: a renewal never moves it.
func (s *Store) renew(r *http.Request) (any, error) {
	token := bearer(r.Header.Get("Authorization"))
	if token == "" {
		return nil, unauthorized(ErrUnauthorized)
	}
	b, err := crud.ReadBody(r, "challenge", "signature")
	if err != nil {
		return nil, err
	}
	challenge := b.Match("challenge", 43, 43, challengePattern)
	signatureText := b.Text("signature", 1, signatureMax)
	if err := b.Err(); err != nil {
		return nil, err
	}
	signature, err := base64.StdEncoding.DecodeString(signatureText)
	if err != nil {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "signature"}, Msg: "signature is standard base64"})
	}
	ctx := r.Context()
	applied, err := MigrationApplied(ctx, s.Pool, RenewalMigration)
	if err != nil {
		return nil, err
	}
	if !applied {
		return nil, renewalUnavailable()
	}
	now := s.now()
	tokenHash := hash(token)
	raw, _ := secret(32)
	fresh := TokenPrefix + raw
	var (
		out     Renewed
		id      string
		refusal error
	)
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var (
			key     []byte
			hardCap time.Time
			err     error
		)
		id, key, hardCap, err = renewable(ctx, tx, tokenHash, now)
		if err != nil {
			return err
		}
		var expires time.Time
		var spent *time.Time
		err = tx.QueryRow(ctx, `SELECT expires_at, spent_at FROM device_renewals WHERE challenge_hash = $1
			AND device_id = $2::uuid AND token_hash = $3 FOR UPDATE`, hash(challenge), id, tokenHash).Scan(&expires, &spent)
		if errors.Is(err, pgx.ErrNoRows) {
			refusal = renewalRefused()
			return nil
		}
		if err != nil {
			return err
		}
		if spent != nil {
			refusal = challengeGone()
			return nil
		}
		ok := now.Before(expires) && verified(key, id, challenge, signature)
		switch {
		case !now.Before(expires):
			refusal = challengeGone()
		case !ok:
			refusal = renewalRefused()
		}
		if refusal != nil {
			_, err := tx.Exec(ctx, `UPDATE device_renewals SET spent_at = $2, outcome = 'refused' WHERE challenge_hash = $1`,
				hash(challenge), now)
			return err
		}
		out = Renewed{Token: fresh, ExpiresAt: crud.Time(minTime(now.Add(s.Idle), hardCap)), HardCapAt: crud.Time(hardCap)}
		if _, err := tx.Exec(ctx, `UPDATE device_tokens SET expires_at = $2 WHERE device_id = $1::uuid
			AND revoked_at IS NULL AND expires_at > $2`, id, now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `INSERT INTO device_tokens (token_hash, device_id, created_at, expires_at, hard_cap_at)
			VALUES ($1, $2, $3, $4, $5)`, hash(fresh), id, now, time.Time(out.ExpiresAt), hardCap); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE device_renewals SET spent_at = $2, outcome = 'renewed', new_token_hash = $3
			WHERE challenge_hash = $1`, hash(challenge), now, hash(fresh)); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE devices SET last_seen_at = $2 WHERE id = $1::uuid`, id, now)
		return err
	})
	if err != nil {
		return nil, unauthorized(err)
	}
	if refusal != nil {
		slog.WarnContext(ctx, "devices: a token renewal was refused", "device", id)
		return nil, refusal
	}
	slog.InfoContext(ctx, "devices: renewed a device token", "device", id)
	return out, nil
}

func renewalRefused() error {
	return httpx.WithReason(http.StatusUnauthorized, "That challenge is not this token's, or the signature does not match this device's key.",
		"renewal_refused")
}

func challengeGone() error {
	return httpx.WithReason(http.StatusGone, "That renewal challenge was used already, or it expired. Ask for a new one.",
		"challenge_gone")
}

// retryAfter is the whole seconds, at least one, until a challenge made at oldest leaves the
// rate limit's hour.
func retryAfter(oldest, now time.Time) int {
	secs := int((oldest.Add(time.Hour).Sub(now) + time.Second - 1) / time.Second)
	return max(secs, 1)
}
