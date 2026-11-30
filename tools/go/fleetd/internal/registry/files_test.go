package registry

import (
	"context"
	"errors"
	"net/http"
	"strings"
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

// A failed blob PUT's error never quotes the presigned URL, whose query holds the signature.
func TestABlobPutErrorHidesTheURL(t *testing.T) {
	c, _ := tlsClient(t, &fake{}, "sbpat_DUMMY1")
	up := Upload{UploadID: "u1", URL: c.base + "/s3put?X-Amz-Signature=SIGDUMMY"}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := c.PutBytes(ctx, up, []byte("abc"))
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("a cancelled PUT answered %v", err)
	}
	if strings.Contains(err.Error(), "SIGDUMMY") || strings.Contains(err.Error(), "s3put") {
		t.Fatalf("the error quotes the URL: %v", err)
	}
}

// Settings reads core's fleet settings at …/fleet-rotator/settings with the token. A 404 with
// no reason is ErrRouteMissing (#8612).
func TestSettingsReadsTheUploadSetting(t *testing.T) {
	f := &fake{}
	c, _ := tlsClient(t, f, "sbpat_DUMMY1")
	ctx := context.Background()
	f.next = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"session_files_upload":true}`))
	}
	s, err := c.Settings(ctx)
	if err != nil || !s.SessionFilesUpload || s.CaptureLogins {
		t.Fatalf("%+v %v", s, err)
	}
	// #9063: the same answer names whether fleetd captures logins.
	f.next = func(w http.ResponseWriter) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"session_files_upload":false,"capture_logins":true}`))
	}
	if s, err = c.Settings(ctx); err != nil || s.SessionFilesUpload || !s.CaptureLogins {
		t.Fatalf("%+v %v", s, err)
	}
	f.next = func(w http.ResponseWriter) { w.WriteHeader(404) }
	if _, err := c.Settings(ctx); !errors.Is(err, ErrRouteMissing) {
		t.Fatalf("404: %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.got[0].method != "GET" || f.got[0].auth != "Bearer sbpat_DUMMY1" || f.got[0].path != "/api/v1/internal/crud/fleet-rotator/settings" {
		t.Errorf("settings %+v", f.got[0])
	}
}
