package blobstore

import (
	"context"
	"net/http"
	"testing"
	"time"
)

// sent begins an upload of body and PUTs it, and answers its id.
func (f *fileCommit) sent(body []byte) string {
	f.h.t.Helper()
	upload := f.begin("fleetd", body)
	if got := put(f.h.t, upload, body); got != http.StatusOK {
		f.h.t.Fatal(got)
	}
	return upload["upload_id"].(string)
}

func (f *fileCommit) named(id, name string) error {
	_, err := f.h.blobs.CommitNamed(context.Background(), "fleetd", fileKinds, id, name, true)
	return err
}

// A commit of other bytes to the same name, sent while the first one's object is stored and its row
// is not yet written, waits: the row names the bytes the object holds.
func TestCommitsToOneNameLeaveTheRowOfTheObject(t *testing.T) {
	h := newHarness(t)
	f := &fileCommit{h: h}
	first, second := f.sent([]byte("first")), f.sent([]byte("second"))
	stored, overtaken := make(chan struct{}), make(chan error, 1)
	h.s3.mu.Lock()
	h.s3.putDone = func(path string, body []byte) {
		if string(body) != "first" || path != "/"+h.bucket+"/t/fleet/a.jsonl" {
			return
		}
		close(stored)
		select {
		case err := <-overtaken:
			t.Errorf("the second commit ended inside the first: %v", err)
		case <-time.After(300 * time.Millisecond):
		}
	}
	h.s3.mu.Unlock()
	done := make(chan error, 1)
	go func() { done <- f.named(first, "fleet/a.jsonl") }()
	<-stored
	go func() { overtaken <- f.named(second, "fleet/a.jsonl") }()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if t.Failed() {
		return
	}
	if err := <-overtaken; err != nil {
		t.Fatal(err)
	}
	body, _ := h.object("t/fleet/a.jsonl")
	if got := h.blobRow("fleet/a.jsonl")["sha256"]; string(body) != "second" || got != sum(body) {
		t.Fatalf("the row names %v, the object is %q", got, body)
	}
}

// A commit that waits for its name lets a removal of its object go first between its tries.
func TestACommitWaitingForItsNameHoldsOffNoRemoval(t *testing.T) {
	h := newHarness(t)
	h.blobs.LockTimeout, h.blobs.LockTries = 50*time.Millisecond, 400
	f := &fileCommit{h: h}
	body := []byte("a chunk")
	id := f.sent(body)
	ctx := context.Background()
	other, err := h.pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Release()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := other.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const lock = "SELECT pg_advisory_lock(hashtextextended($1, 0))"
	exec(lock, nameLock("t/fleet/a.jsonl"))
	done := make(chan error, 1)
	go func() { done <- f.named(id, "fleet/a.jsonl") }()
	for waiting := false; !waiting; time.Sleep(5 * time.Millisecond) {
		if err := h.pool.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"+
			" AND database = (SELECT oid FROM pg_database WHERE datname = current_database()))").Scan(&waiting); err != nil {
			t.Fatal(err)
		}
	}
	exec("SET lock_timeout = '5s'")
	exec(lock, objectLock(backendS3, sum(body)))
	exec("RESET lock_timeout")
	exec("SELECT pg_advisory_unlock_all()")
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
