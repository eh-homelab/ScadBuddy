package blobstore

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// fileKinds are the kinds the CommitFile tests begin and commit.
var fileKinds = map[string]int64{"invoice_file": 1 << 20}

func attachment(sha string) string { return "attachment-" + sha }

// fileCommit begins and commits files as area invoice-file-uploads does, counting the
// checks CommitFile runs.
type fileCommit struct {
	h      *harness
	checks int
	refuse error
}

func (f *fileCommit) begin(caller string, body []byte) map[string]any {
	f.h.t.Helper()
	got, err := f.h.blobs.BeginUpload(context.Background(), caller, fileKinds, "invoice_file",
		int64(len(body)), sum(body), "application/pdf")
	if err != nil {
		f.h.t.Fatal(err)
	}
	headers := map[string]any{}
	for name, value := range got.Headers {
		headers[name] = value
	}
	return map[string]any{"upload_id": got.UploadID, "url": got.URL, "headers": headers}
}

func (f *fileCommit) commit(caller string, upload map[string]any) (FileUpload, error) {
	accept := func(c string) bool { return c == caller }
	check := func(mediaType string, head []byte) error {
		f.checks++
		if mediaType != "application/pdf" || !bytes.HasPrefix(head, []byte("%PDF-")) {
			return errors.New("not the PDF begin was given")
		}
		return f.refuse
	}
	return f.h.blobs.CommitFile(context.Background(), accept, fileKinds, upload["upload_id"].(string), attachment, check)
}

var filePDF = []byte("%PDF-1.4\n% an invoice\n%%EOF\n")

func TestACommitFileSentAgainAnswersAsTheFirst(t *testing.T) {
	f := &fileCommit{h: newHarness(t)}
	upload := f.begin("invoice-file:a", filePDF)
	if got := put(t, upload, filePDF); got != http.StatusOK {
		t.Fatal(got)
	}
	first, err := f.commit("invoice-file:a", upload)
	if err != nil {
		t.Fatal(err)
	}
	want := FileUpload{Key: attachment(sum(filePDF)), SHA256: sum(filePDF), Size: int64(len(filePDF)),
		MediaType: "application/pdf", Caller: "invoice-file:a", Nonce: first.Nonce}
	if first != want || first.Nonce == "" {
		t.Fatalf("%+v", first)
	}
	if staged := f.h.stagingKeys(); len(staged) != 0 {
		t.Fatalf("the staging object stayed: %v", staged)
	}
	puts := f.h.s3.puts
	// The staging object is gone, so the second commit reads the blob the first published.
	again, err := f.commit("invoice-file:a", upload)
	if err != nil || again != first {
		t.Fatalf("%+v %v", again, err)
	}
	if f.checks != 2 {
		t.Errorf("checked %d times; the blob is checked again", f.checks)
	}
	if f.h.s3.puts != puts {
		t.Errorf("the second commit wrote %d objects", f.h.s3.puts-puts)
	}
	data, found, err := f.h.blobs.ReadFile(context.Background(), first.Key, FileEntry, 1<<20)
	if err != nil || !found || !bytes.Equal(data, filePDF) {
		t.Fatalf("%q %v %v", data, found, err)
	}
}

// published: an upload whose staging object never existed, of bytes the store holds as the
// blob already, is accepted with no PUT. The signed size and SHA-256 are the proof of the
// bytes (files.go `published`).
func TestACommitFileOfABlobTheStoreHoldsNeedsNoPut(t *testing.T) {
	f := &fileCommit{h: newHarness(t)}
	ctx := context.Background()
	key := attachment(sum(filePDF))
	if err := f.h.blobs.PublishFile(ctx, key, FileEntry, bytes.NewReader(filePDF)); err != nil {
		t.Fatal(err)
	}
	puts := f.h.s3.puts
	upload := f.begin("invoice-file:b", filePDF)
	got, err := f.commit("invoice-file:b", upload)
	if err != nil || got.Key != key || got.SHA256 != sum(filePDF) || got.Size != int64(len(filePDF)) ||
		got.Caller != "invoice-file:b" {
		t.Fatalf("%+v %v", got, err)
	}
	if f.checks != 1 {
		t.Errorf("checked %d times", f.checks)
	}
	if f.h.s3.puts != puts {
		t.Errorf("the commit wrote %d objects", f.h.s3.puts-puts)
	}

	// The blob's bytes still meet check: one it refuses is answered as check answers it.
	f.refuse = httpx.WithReason(http.StatusUnsupportedMediaType, "refused", "file_not_supported")
	if _, err := f.commit("invoice-file:b", f.begin("invoice-file:b", filePDF)); !errors.Is(err, f.refuse) {
		t.Fatalf("%v", err)
	}
	f.refuse = nil

	// With no such blob, nothing was uploaded.
	other := []byte("%PDF-1.4\n% another invoice\n%%EOF\n")
	_, err = f.commit("invoice-file:b", f.begin("invoice-file:b", other))
	if status, reason := reasonOf(err); status != http.StatusConflict || reason != "upload_not_received" {
		t.Fatalf("%d %q %v", status, reason, err)
	}
}
