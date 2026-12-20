// Package stillurl is a camera still's signed URL (#10852): a link to one still of one
// printer that a browser can load with no session, for a push notice's image. Python's copy of
// the signing, and the format, are backend/scadbuddy/camera/still_url.py; both are held to
// backend/tests/fixtures/still-url-vectors.json.
//
// The URL is GET /api/v1/printers/{printer_id}/camera/stills/{name}/signed?expires=&signature=.
// signature is the hex HMAC-SHA256 of "camera-still\n" + printer + "\n" + name + "\n" +
// expires under a key HKDF derives from the KEK (KeyInfo), so making one takes the KEK. It names one still of one printer and lives Life. A
// signed URL is a bearer secret for that time: never log one.
package stillurl

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// KeyInfo is the HKDF label of the URL's key under the KEK.
	KeyInfo = "scadbuddy:camera:still-url:v1"
	// Life is how long a URL lives: a push service holds a push for the agent's PUSH_TTL_S (15
	// minutes, agent/src/notify/dispatcher.ts), and the phone loads the image when it shows the
	// notice, so a URL signed as the push is sent must hold that long, with 5 minutes more for
	// the send itself and the replicas' clocks.
	Life = 20 * time.Minute
	// skew is how much later than now+Life an expiry may be and still be taken: a replica
	// whose clock runs ahead signs one that much later.
	skew = time.Minute
	// label is the MAC's first line: a still URL's MAC is no other MAC under the key.
	label = "camera-still"
)

var (
	digits = regexp.MustCompile(`^[0-9]{1,12}$`)
	hexMAC = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// The reasons Check refuses a URL; none holds a part of it.
var (
	ErrMalformed = errors.New("malformed")
	ErrExpired   = errors.New("expired")
	ErrTooLong   = errors.New("too_long")
	ErrBadMAC    = errors.New("bad_mac")
	ErrNoKey     = errors.New("no_key")
)

// Path is the still's signed route, with no query.
func Path(printer, name string) string {
	return "/api/v1/printers/" + url.PathEscape(printer) + "/camera/stills/" + url.PathEscape(name) + "/signed"
}

// Key is the URL key HKDF derives from kek under KeyInfo.
func Key(kek *seal.KEK) []byte {
	key, err := hkdf.Key(sha256.New, kek.Key(), nil, KeyInfo, 32)
	if err != nil {
		panic(err)
	}
	return key
}

// MAC is the hex HMAC-SHA256 of a still's URL under key.
func MAC(key []byte, printer, name, expires string) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(strings.Join([]string{label, printer, name, expires}, "\n")))
	return hex.EncodeToString(mac.Sum(nil))
}

// SignAt is the still's signed URL (a path and its query) under key, which expires at expiry.
func SignAt(key []byte, printer, name string, expiry time.Time) string {
	expires := strconv.FormatInt(expiry.Unix(), 10)
	return Path(printer, name) + "?expires=" + expires + "&signature=" + MAC(key, printer, name, expires)
}

// Sign is the still's signed URL under the current KEK, living Life from now; "" when keys
// hold no KEK.
func Sign(keys *seal.Keys, printer, name string, now time.Time) string {
	if keys == nil || keys.Current == nil {
		return ""
	}
	return SignAt(Key(keys.Current), printer, name, now.Add(Life))
}

// Check says whether expires and signature sign the printer's still at now under the current
// KEK or, during a rotation, the one before it. The error is one of the reasons above.
func Check(keys *seal.Keys, printer, name, expires, signature string, now time.Time) error {
	if !digits.MatchString(expires) || !hexMAC.MatchString(signature) {
		return ErrMalformed
	}
	at, _ := strconv.ParseInt(expires, 10, 64)
	expiry := time.Unix(at, 0)
	if !now.Before(expiry) {
		return ErrExpired
	}
	if expiry.After(now.Add(Life + skew)) {
		return ErrTooLong
	}
	if keys == nil || keys.Current == nil {
		return ErrNoKey
	}
	for _, kek := range []*seal.KEK{keys.Current, keys.Previous} {
		if kek != nil && hmac.Equal([]byte(signature), []byte(MAC(Key(kek), printer, name, expires))) {
			return nil
		}
	}
	return ErrBadMAC
}
