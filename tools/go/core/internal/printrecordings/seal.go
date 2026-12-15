package printrecordings

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
)

// The sealed envelope of camera_presign, camera_export (#10490), camera_timelapse (#7331) and
// camera_still (#9925), each with its own associated data: backend/scadbuddy/camera/presign_seal.py has the
// reasons and the wire, which this copy matches (held to
// backend/tests/fixtures/camera-presign-seal-vectors.json). Any Temporal client of the
// namespace can start, poll or read an activity on the camera queue; only a holder of the key
// can ask the recorders to sign, read the URLs they answer, or answer in their place.
const (
	sealKeyLabel   = "scadbuddy camera_presign v1\x00"
	sealRequestAAD = "scadbuddy camera_presign request v1"
	sealAnswerAAD  = "scadbuddy camera_presign response v1\x00"
	// exportRequestAAD and exportAnswerAAD are camera_export's (presign_seal.py `EXPORT`).
	exportRequestAAD = "scadbuddy camera_export request v1"
	exportAnswerAAD  = "scadbuddy camera_export response v1\x00"
	// timelapseRequestAAD and timelapseAnswerAAD are camera_timelapse's (presign_seal.py
	// `TIMELAPSE`).
	timelapseRequestAAD = "scadbuddy camera_timelapse request v1"
	timelapseAnswerAAD  = "scadbuddy camera_timelapse response v1\x00"
	// stillRequestAAD and stillAnswerAAD are camera_still's (presign_seal.py `STILL`).
	stillRequestAAD = "scadbuddy camera_still request v1"
	stillAnswerAAD  = "scadbuddy camera_still response v1\x00"
	sealNonceBytes  = 12
	// MinPresignSecret is the shortest secret either side takes.
	MinPresignSecret = 32
)

// PresignKey derives the AES-256 key from the secret core and the recorders share
// (SCADBUDDY_CAMERA_PRESIGN_KEY).
func PresignKey(secret string) ([]byte, error) {
	if len(secret) < MinPresignSecret {
		return nil, fmt.Errorf("the presign secret has fewer than %d characters", MinPresignSecret)
	}
	sum := sha256.Sum256([]byte(sealKeyLabel + secret))
	return sum[:], nil
}

func sealWith(key, nonce []byte, plain any, aad []byte) (string, error) {
	body, err := json.Marshal(plain)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(gcm.Seal(append([]byte{}, nonce...), nonce, body, aad)), nil
}

func openWith(key []byte, sealed string, aad []byte, out any) ([]byte, error) {
	raw, err := base64.StdEncoding.Strict().DecodeString(sealed)
	if err != nil || len(raw) <= sealNonceBytes+16 {
		return nil, errors.New("not a sealed value")
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := raw[:sealNonceBytes]
	body, err := gcm.Open(nil, nonce, raw[sealNonceBytes:], aad)
	if err != nil {
		return nil, errors.New("the value does not open under the presign key")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return nil, fmt.Errorf("the sealed value is not the JSON it should be: %w", err)
	}
	return nonce, nil
}

// sealRequest seals a camera_presign request under a fresh nonce, which the answer is bound to.
func sealRequest(key []byte, plain any) (sealed string, nonce []byte, err error) {
	return sealFresh(key, plain, sealRequestAAD)
}

// sealExportRequest seals a camera_export request as sealRequest does.
func sealExportRequest(key []byte, plain any) (sealed string, nonce []byte, err error) {
	return sealFresh(key, plain, exportRequestAAD)
}

func sealFresh(key []byte, plain any, aad string) (sealed string, nonce []byte, err error) {
	nonce = make([]byte, sealNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return "", nil, err
	}
	sealed, err = sealWith(key, nonce, plain, []byte(aad))
	return sealed, nonce, err
}

// openTimelapseAnswer opens camera_timelapse's answer to the request sealed under requestNonce.
func openTimelapseAnswer(key, requestNonce []byte, sealed string, out any) error {
	_, err := openWith(key, sealed, append([]byte(timelapseAnswerAAD), requestNonce...), out)
	return err
}

// openStillAnswer opens camera_still's answer to the request sealed under requestNonce.
func openStillAnswer(key, requestNonce []byte, sealed string, out any) error {
	_, err := openWith(key, sealed, append([]byte(stillAnswerAAD), requestNonce...), out)
	return err
}

// openExportAnswer opens camera_export's answer to the request sealed under requestNonce.
func openExportAnswer(key, requestNonce []byte, sealed string, out any) error {
	_, err := openWith(key, sealed, append([]byte(exportAnswerAAD), requestNonce...), out)
	return err
}

// openAnswer opens the recorder's answer to the request sealed under requestNonce.
func openAnswer(key, requestNonce []byte, sealed string, out any) error {
	_, err := openWith(key, sealed, append([]byte(sealAnswerAAD), requestNonce...), out)
	return err
}
