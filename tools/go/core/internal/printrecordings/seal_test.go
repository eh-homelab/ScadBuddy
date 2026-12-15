package printrecordings

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

type sealVectors struct {
	Secret          string         `json:"secret"`
	KeyHex          string         `json:"key_hex"`
	Request         map[string]any `json:"request"`
	RequestNonceHex string         `json:"request_nonce_hex"`
	SealedRequest   string         `json:"sealed_request"`
	Response        map[string]any `json:"response"`
	SealedResponse  string         `json:"sealed_response"`
	// #10490: camera_export's envelope of the same plaintexts.
	SealedExportRequest  string `json:"sealed_export_request"`
	SealedExportResponse string `json:"sealed_export_response"`
	// #7331: camera_timelapse's.
	SealedTimelapseRequest  string `json:"sealed_timelapse_request"`
	SealedTimelapseResponse string `json:"sealed_timelapse_response"`
	// #9925: camera_still's.
	SealedStillRequest  string `json:"sealed_still_request"`
	SealedStillResponse string `json:"sealed_still_response"`
}

func readSealVectors(t *testing.T) sealVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "backend", "tests", "fixtures", "camera-presign-seal-vectors.json"))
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
	key, err := PresignKey(v.Secret)
	if err != nil || hex.EncodeToString(key) != v.KeyHex {
		t.Fatalf("key %x %v", key, err)
	}
	var req map[string]any
	nonce, err := openWith(key, v.SealedRequest, []byte(sealRequestAAD), &req)
	if err != nil || hex.EncodeToString(nonce) != v.RequestNonceHex || !reflect.DeepEqual(req, v.Request) {
		t.Fatalf("request %v %v", req, err)
	}
	var answer map[string]any
	if err := openAnswer(key, nonce, v.SealedResponse, &answer); err != nil || !reflect.DeepEqual(answer, v.Response) {
		t.Fatalf("answer %v %v", answer, err)
	}
	// Bound to its request: another request's nonce does not open it.
	if err := openAnswer(key, make([]byte, sealNonceBytes), v.SealedResponse, &answer); err == nil {
		t.Fatal("an answer opened under another request's nonce")
	}
	// A request does not open as an answer, nor an answer as a request.
	if err := openAnswer(key, nonce, v.SealedRequest, &answer); err == nil {
		t.Fatal("a request opened as an answer")
	}
}

func TestTheExportSealOpensPythonsValuesAndNoPresignOnes(t *testing.T) {
	v := readSealVectors(t)
	key, _ := PresignKey(v.Secret)
	var req map[string]any
	nonce, err := openWith(key, v.SealedExportRequest, []byte(exportRequestAAD), &req)
	if err != nil || !reflect.DeepEqual(req, v.Request) {
		t.Fatalf("export request %v %v", req, err)
	}
	var answer map[string]any
	if err := openExportAnswer(key, nonce, v.SealedExportResponse, &answer); err != nil || !reflect.DeepEqual(answer, v.Response) {
		t.Fatalf("export answer %v %v", answer, err)
	}
	// One activity's envelope never opens as the other's.
	if err := openExportAnswer(key, nonce, v.SealedResponse, &answer); err == nil {
		t.Fatal("a presign answer opened as an export answer")
	}
	if err := openAnswer(key, nonce, v.SealedExportResponse, &answer); err == nil {
		t.Fatal("an export answer opened as a presign answer")
	}
	if _, err := openWith(key, v.SealedExportRequest, []byte(sealRequestAAD), &req); err == nil {
		t.Fatal("an export request opened as a presign request")
	}
}

func TestTheSealRefusesAnotherKeyAndAShortSecret(t *testing.T) {
	v := readSealVectors(t)
	other, _ := PresignKey(strings.Repeat("o", MinPresignSecret))
	var req map[string]any
	if _, err := openWith(other, v.SealedRequest, []byte(sealRequestAAD), &req); err == nil {
		t.Fatal("opened under another key")
	}
	if _, err := openWith(other, "not base64!", []byte(sealRequestAAD), &req); err == nil {
		t.Fatal("opened a value that is not sealed")
	}
	if _, err := PresignKey(strings.Repeat("s", MinPresignSecret-1)); err == nil {
		t.Fatal("took a short secret")
	}
}

// recorder answers as camera_presign does: it opens the request under its key and seals its
// answer to the request's nonce.
func recorder(t *testing.T, key []byte, answerKey []byte) func(context.Context, map[string]any, any) error {
	return func(_ context.Context, input map[string]any, out any) error {
		var req struct {
			Keys     []string `json:"keys"`
			Expires  int      `json:"expires_s"`
			IssuedAt int64    `json:"issued_at"`
		}
		nonce, err := openWith(key, input["sealed"].(string), []byte(sealRequestAAD), &req)
		if err != nil {
			t.Fatalf("the recorder could not open core's request: %v", err)
		}
		if req.Expires != int(urlLife/time.Second) || time.Since(time.Unix(req.IssuedAt, 0)).Abs() > time.Minute {
			t.Fatalf("request %+v", req)
		}
		sigs := make([]string, len(req.Keys))
		for i := range sigs {
			sigs[i] = "sig" + strconv.Itoa(i)
		}
		answer := signed{Base: "https://s3/b/", Query: "q", Signatures: sigs, ExpiresAt: time.Now().Add(urlLife)}
		sealed, err := sealWith(answerKey, bytes.Repeat([]byte{7}, sealNonceBytes), answer, append([]byte(sealAnswerAAD), nonce...))
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(map[string]any{"v": 1, "sealed": sealed})
		return json.Unmarshal(raw, out)
	}
}

func TestTheSignerSealsItsRequestAndOpensOnlyTheRecordersAnswer(t *testing.T) {
	key, _ := PresignKey(strings.Repeat("k", MinPresignSecret))
	s := &CameraSigner{Key: key, execute: recorder(t, key, key)}
	urls, err := s.Sign(context.Background(), []string{"a.mp4", "b.mp4"})
	if err != nil || len(urls) != 2 || urls[1] != "https://s3/b/b.mp4?q&X-Amz-Signature=sig1" {
		t.Fatalf("%v %v", urls, err)
	}
	// A poller without the key answers with URLs of its own: core refuses them.
	forger, _ := PresignKey(strings.Repeat("f", MinPresignSecret))
	s = &CameraSigner{Key: key, execute: recorder(t, key, forger)}
	if _, err := s.Sign(context.Background(), []string{"c.mp4"}); err == nil || !strings.Contains(err.Error(), "answer") {
		t.Fatalf("took a forged answer: %v", err)
	}
}
