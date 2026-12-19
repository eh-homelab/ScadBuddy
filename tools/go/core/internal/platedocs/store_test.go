package platedocs

import (
	"errors"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

func TestTheSourcesAndTheTouchReadTheDatabase(t *testing.T) {
	pool := testdb.New(t)
	ctx := t.Context()
	if _, err := pool.Exec(ctx, `
		INSERT INTO store_blobs (key, sha256, kind, backend, backend_id, size)
			VALUES ('output-m1', 'abc123', 'output', 's3', 'x/abc123', 10),
			       ('plate_mesh-1', 'm1', 'plate_mesh', 's3', 'x/m1', 3);
		UPDATE store_blobs SET touched_at = now() - interval '2 days';
		INSERT INTO outputs (output_id, slug, meta, created_at, model_blob)
			VALUES ('o-with', 'name-tag', '{}', now(), 'output-m1'),
			       ('o-without', 'name-tag', '{}', now(), NULL);
		INSERT INTO library_files (id, folder_id, name, size, sha256, blob_key, media_type,
			updated_at, deleted_at) OVERRIDING SYSTEM VALUE VALUES
			(1000000001, NULL, 'a.3mf', 10, 'def456', 'library-def456', 'model/3mf', now(), NULL),
			(1000000002, NULL, 'b.3mf', 10, 'aaa', 'library-aaa', 'model/3mf', now(), now())`); err != nil {
		t.Fatal(err)
	}
	sources, blobs := Store(pool, blobstore.New(pool, nil, nil, nil))

	for id, want := range map[string]struct {
		sha   string
		found bool
	}{"o-with": {"abc123", true}, "o-without": {"", true}, "o-none": {"", false}} {
		sha, found, err := sources.OutputSHA(ctx, id)
		if err != nil || sha != want.sha || found != want.found {
			t.Errorf("output %s: %q %v %v", id, sha, found, err)
		}
	}
	for id, want := range map[int64]struct {
		sha   string
		found bool
	}{1000000001: {"def456", true}, 1000000002: {"", false}, 1000000003: {"", false}} {
		sha, found, err := sources.LibrarySHA(ctx, id)
		if err != nil || sha != want.sha || found != want.found {
			t.Errorf("library %d: %q %v %v", id, sha, found, err)
		}
	}

	kept, err := blobs.Touch(ctx, []string{"plate_mesh-1", "plate_mesh-gone"})
	if err != nil || kept != 1 {
		t.Fatalf("touch: %d %v", kept, err)
	}
	var fresh bool
	if err := pool.QueryRow(ctx, `SELECT touched_at > now() - interval '1 minute' FROM store_blobs
		WHERE key = 'plate_mesh-1'`).Scan(&fresh); err != nil || !fresh {
		t.Errorf("the mesh was not touched: %v %v", fresh, err)
	}
	if _, found, err := blobs.Read(ctx, "plate_document-v2-none", DocumentLimit); found || err != nil {
		t.Errorf("a missing document: %v %v", found, err)
	}
	if _, _, err := blobs.Read(ctx, "output-m1", 4); !errors.Is(err, ErrTooLarge) {
		t.Errorf("past the limit: %v", err)
	}
}
