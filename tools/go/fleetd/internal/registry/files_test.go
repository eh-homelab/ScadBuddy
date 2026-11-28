package registry

import (
	"context"
	"net/http"
	"testing"
)

// The routes carry the token; the PUT to the blob store's presigned URL carries its signed
// headers and never the token (#8612).
func TestTheBlobPutCarriesNoToken(t *testing.T) {
	f := &fake{}
	c, _ := tlsClient(t, f, "sbpat_DUMMY1")
	ctx := context.Background()
	f.next = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"recorded":false,"upload":{"upload_id":"u1","url":"` + c.base + `/s3put","headers":{"x-amz-checksum-sha256":"abc"}}}`))
	}
	began, err := c.BeginUpload(ctx, machineID, sessionID, Begin{Path: "transcript.jsonl", Size: 3, SHA256: "x"})
	if err != nil || began.Upload == nil {
		t.Fatalf("%+v %v", began, err)
	}
	f.next = func(w http.ResponseWriter) { w.WriteHeader(200) }
	if err := c.PutBytes(ctx, *began.Upload, []byte("abc")); err != nil {
		t.Fatal(err)
	}
	f.next = func(w http.ResponseWriter) { w.WriteHeader(403) }
	if err := c.PutBytes(ctx, *began.Upload, []byte("abc")); err == nil {
		t.Fatal("a refused PUT was taken")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.got) != 3 {
		t.Fatalf("%+v", f.got)
	}
	if f.got[0].auth != "Bearer sbpat_DUMMY1" || f.got[0].path != "/api/v1/internal/crud/fleet-rotator/machines/"+machineID+"/sessions/"+sessionID+"/files/uploads" {
		t.Errorf("begin %+v", f.got[0])
	}
	if f.got[1].method != "PUT" || f.got[1].auth != "" {
		t.Errorf("the blob PUT %+v carries the token", f.got[1])
	}
}
