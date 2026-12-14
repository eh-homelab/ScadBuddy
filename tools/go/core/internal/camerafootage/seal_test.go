package camerafootage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

type sealVectors struct {
	Secret          string         `json:"secret"`
	KeyHex          string         `json:"key_hex"`
	Op              string         `json:"op"`
	Request         map[string]any `json:"request"`
	RequestNonceHex string         `json:"request_nonce_hex"`
	SealedRequest   string         `json:"sealed_request"`
	Response        map[string]any `json:"response"`
	SealedResponse  string         `json:"sealed_response"`
}

func readSealVectors(t *testing.T) sealVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "backend", "tests", "fixtures", "camera-footage-seal-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v sealVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestTheSealOpensPythonsValues(t *testing.T) {
	v := readSealVectors(t)
	key, err := FootageKey(v.Secret)
	if err != nil || hex.EncodeToString(key) != v.KeyHex {
		t.Fatalf("key %x %v", key, err)
	}
	var req map[string]any
	nonce, err := openWith(key, v.SealedRequest, requestAAD(v.Op), &req)
	if err != nil || hex.EncodeToString(nonce) != v.RequestNonceHex || !reflect.DeepEqual(req, v.Request) {
		t.Fatalf("request %v %v", req, err)
	}
	var answer map[string]any
	if err := openAnswer(key, v.Op, nonce, v.SealedResponse, &answer); err != nil || !reflect.DeepEqual(answer, v.Response) {
		t.Fatalf("answer %v %v", answer, err)
	}
}

func TestASealedValueOpensOnlyForItsActivityAndRequest(t *testing.T) {
	v := readSealVectors(t)
	key, _ := FootageKey(v.Secret)
	nonce, _ := hex.DecodeString(v.RequestNonceHex)
	var out map[string]any
	// A delete request does not open as a listing's.
	if _, err := openWith(key, v.SealedRequest, requestAAD(ListActivity), &out); err == nil {
		t.Fatal("a delete request opened as a listing")
	}
	// Nor under camera_presign's key, the same secret's other label.
	presign := sha256.Sum256([]byte("scadbuddy camera_presign v1\x00" + v.Secret))
	if _, err := openWith(presign[:], v.SealedRequest, requestAAD(DeleteActivity), &out); err == nil {
		t.Fatal("a footage request opened under the presign key")
	}
	// An answer is bound to its request's nonce and its activity.
	if err := openAnswer(key, v.Op, make([]byte, sealNonceBytes), v.SealedResponse, &out); err == nil {
		t.Fatal("an answer opened under another request's nonce")
	}
	if err := openAnswer(key, ListActivity, nonce, v.SealedResponse, &out); err == nil {
		t.Fatal("a delete's answer opened as a listing's")
	}
	if _, err := FootageKey("short"); err == nil {
		t.Fatal("a short secret made a key")
	}
}

func TestTheRecorderTakesOnlyAnAnswerSealedToItsRequest(t *testing.T) {
	key, _ := FootageKey("presign-secret-of-core-and-the-recorders-0001")
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	var sent map[string]any
	honest := &CameraRecorder{Key: key, Now: func() time.Time { return now },
		execute: func(_ context.Context, op string, input map[string]any, out any) error {
			var plain map[string]any
			nonce, err := openWith(key, input["sealed"].(string), requestAAD(op), &plain)
			if err != nil {
				return err
			}
			sent = plain
			sealed, err := sealWith(key, make([]byte, sealNonceBytes), Deleted{Deleted: []string{"k"}}, answerAAD(op, nonce))
			if err != nil {
				return err
			}
			return remarshal(map[string]any{"v": 1, "sealed": sealed}, out)
		}}
	got, err := honest.Delete(t.Context(), []string{"k"})
	if err != nil || !reflect.DeepEqual(got.Deleted, []string{"k"}) {
		t.Fatalf("%+v %v", got, err)
	}
	if sent["issued_at"] != float64(now.Unix()) || !reflect.DeepEqual(sent["keys"], []any{"k"}) {
		t.Fatalf("sent %v", sent)
	}
	// A poller that took the task, with no key, cannot answer "deleted".
	other, _ := FootageKey("a-rogue-temporal-client-key-of-32-chars")
	rogue := &CameraRecorder{Key: key, execute: func(_ context.Context, op string, _ map[string]any, out any) error {
		sealed, _ := sealWith(other, make([]byte, sealNonceBytes), Deleted{Deleted: []string{"k"}}, answerAAD(op, make([]byte, sealNonceBytes)))
		return remarshal(map[string]any{"v": 1, "sealed": sealed}, out)
	}}
	if _, err := rogue.Delete(t.Context(), []string{"k"}); err == nil {
		t.Fatal("an answer sealed by another key was taken")
	}
}

func remarshal(in, out any) error {
	raw, err := json.Marshal(in)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, out)
}
