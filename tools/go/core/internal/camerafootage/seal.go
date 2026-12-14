package camerafootage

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

// The sealed envelope of camera_delete and camera_list: backend/scadbuddy/camera/footage_seal.py
// has the reasons and the wire, which this copy matches (held to
// backend/tests/fixtures/camera-footage-seal-vectors.json). Any Temporal client of the namespace
// can start, poll or read an activity on the camera queue; only a holder of the key can ask the
// recorders to delete or list footage, read their answers, or answer in their place. The key is
// derived from SCADBUDDY_CAMERA_PRESIGN_KEY under a label of its own, and the activity's name is
// in the associated data, so a camera_presign or camera_list request never opens as a delete.
const (
	sealKeyLabel   = "scadbuddy camera_footage v1\x00"
	sealRequestAAD = "scadbuddy camera_footage request v1\x00"
	sealAnswerAAD  = "scadbuddy camera_footage response v1\x00"
	sealNonceBytes = 12
	// minSecret is the shortest secret either side takes (presign_seal.py MIN_SECRET_CHARS).
	minSecret = 32
)

// FootageKey derives the AES-256 key of the footage activities from the secret core and the
// recorders share (SCADBUDDY_CAMERA_PRESIGN_KEY).
func FootageKey(secret string) ([]byte, error) {
	if len(secret) < minSecret {
		return nil, fmt.Errorf("the presign secret has fewer than %d characters", minSecret)
	}
	sum := sha256.Sum256([]byte(sealKeyLabel + secret))
	return sum[:], nil
}

func requestAAD(op string) []byte { return []byte(sealRequestAAD + op) }

func answerAAD(op string, requestNonce []byte) []byte {
	return append([]byte(sealAnswerAAD+op+"\x00"), requestNonce...)
}

func gcm(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func sealWith(key, nonce []byte, plain any, aad []byte) (string, error) {
	body, err := json.Marshal(plain)
	if err != nil {
		return "", err
	}
	aead, err := gcm(key)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(aead.Seal(append([]byte{}, nonce...), nonce, body, aad)), nil
}

func openWith(key []byte, sealed string, aad []byte, out any) ([]byte, error) {
	raw, err := base64.StdEncoding.Strict().DecodeString(sealed)
	if err != nil || len(raw) <= sealNonceBytes+16 {
		return nil, errors.New("not a sealed value")
	}
	aead, err := gcm(key)
	if err != nil {
		return nil, err
	}
	nonce := raw[:sealNonceBytes]
	body, err := aead.Open(nil, nonce, raw[sealNonceBytes:], aad)
	if err != nil {
		return nil, errors.New("the value does not open under the footage key")
	}
	if err := json.Unmarshal(body, out); err != nil {
		return nil, fmt.Errorf("the sealed value is not the JSON it should be: %w", err)
	}
	return nonce, nil
}

// sealRequest seals op's request under a fresh nonce, which the answer is bound to.
func sealRequest(key []byte, op string, plain any) (sealed string, nonce []byte, err error) {
	nonce = make([]byte, sealNonceBytes)
	if _, err := rand.Read(nonce); err != nil {
		return "", nil, err
	}
	sealed, err = sealWith(key, nonce, plain, requestAAD(op))
	return sealed, nonce, err
}

// openAnswer opens the recorder's answer to op's request sealed under requestNonce.
func openAnswer(key []byte, op string, requestNonce []byte, sealed string, out any) error {
	_, err := openWith(key, sealed, answerAAD(op, requestNonce), out)
	return err
}
