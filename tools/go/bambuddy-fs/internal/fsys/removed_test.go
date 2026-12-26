package fsys

import (
	"slices"
	"syscall"
	"testing"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// noKernel answers the bridge's notifications where no kernel is mounted.
type noKernel struct{}

func (noKernel) DeleteNotify(uint64, uint64, string) fuse.Status         { return fuse.OK }
func (noKernel) EntryNotify(uint64, string) fuse.Status                  { return fuse.OK }
func (noKernel) InodeNotify(uint64, int64, int64) fuse.Status            { return fuse.OK }
func (noKernel) InodeNotifyStoreCache(uint64, int64, []byte) fuse.Status { return fuse.OK }
func (noKernel) InodeRetrieveCache(uint64, int64, []byte) (int, fuse.Status) {
	return 0, fuse.OK
}

// bridge serves lib to requests made directly, so these tests need no /dev/fuse and set
// the order the kernel's requests finish in.
func bridge(t *testing.T, lib Library, opts Options) (fuse.RawFileSystem, *dir) {
	t.Helper()
	opts.CacheDir, opts.StateDir = t.TempDir(), t.TempDir()
	root := NewRoot(lib, opts).(*dir)
	return fs.NewNodeFS(root, &fs.Options{ServerCallbacks: noKernel{}}), root
}

var atRoot = fuse.InHeader{NodeId: fuse.FUSE_ROOT_ID}

func ok(t *testing.T, what string, s fuse.Status) {
	t.Helper()
	if !s.Ok() {
		t.Fatalf("%s: %v", what, s)
	}
}

// unlinkDuringLookup unlinks name while a lookup of it is in flight. go-fuse adds the
// node a lookup found to its tree after the handler answers, here after the unlink.
func unlinkDuringLookup(t *testing.T, raw fuse.RawFileSystem, root *dir, name string) {
	t.Helper()
	found := root.GetChild(name)
	if found == nil {
		t.Fatalf("no node for %s", name)
	}
	ok(t, "unlink", raw.Unlink(nil, &atRoot, name))
	root.AddChild(name, found, true)
}

// closeFile is the kernel's close: a flush and then the release.
func closeFile(t *testing.T, raw fuse.RawFileSystem, node, fh uint64) {
	t.Helper()
	h := fuse.InHeader{NodeId: node}
	ok(t, "flush", raw.Flush(nil, &fuse.FlushIn{InHeader: h, Fh: fh}))
	raw.Release(nil, &fuse.ReleaseIn{InHeader: h, Fh: fh})
}

func TestAFileRemovedDuringALookupIsNotUploaded(t *testing.T) {
	for name, opts := range map[string]Options{"upload on close": {}, "write-back": {WriteBack: true}} {
		t.Run(name, func(t *testing.T) {
			lib := newFakeLibrary()
			raw, root := bridge(t, lib, opts)
			var out fuse.CreateOut
			ok(t, "create", raw.Create(nil, &fuse.CreateIn{InHeader: atRoot, Flags: syscall.O_WRONLY}, "scratch.3mf", &out))
			unlinkDuringLookup(t, raw, root, "scratch.3mf")

			if s := raw.Lookup(nil, &atRoot, "scratch.3mf", &fuse.EntryOut{}); s != fuse.ENOENT {
				t.Errorf("the removed file is still found: %v", s)
			}
			if got := listed(t, root); len(got) != 0 {
				t.Errorf("the removed file is still listed: %v", got)
			}

			closeFile(t, raw, out.NodeId, out.Fh)
			lib.locked(func() {
				if lib.uploads != 0 {
					t.Errorf("the removed file was uploaded")
				}
			})
			if n, _ := root.tree.unsent.totals(); n != 0 {
				t.Errorf("the removed file was queued")
			}
			var again fuse.CreateOut
			ok(t, "create again", raw.Create(nil, &fuse.CreateIn{InHeader: atRoot, Flags: syscall.O_WRONLY}, "scratch.3mf", &again))
			if got := listed(t, root); !slices.Equal(got, []string{"scratch.3mf"}) {
				t.Errorf("the file created since: %v", got)
			}
		})
	}
}

func TestAStoredFileRemovedDuringALookupIsNotUploadedAgain(t *testing.T) {
	lib := newFakeLibrary()
	lib.file(10, "a.3mf", 0, []byte("old"))
	raw, root := bridge(t, lib, Options{})
	open := func(name string) (uint64, uint64) {
		t.Helper()
		var entry fuse.EntryOut
		ok(t, "lookup", raw.Lookup(nil, &atRoot, name, &entry))
		var out fuse.OpenOut
		h := fuse.InHeader{NodeId: entry.NodeId}
		ok(t, "open", raw.Open(nil, &fuse.OpenIn{InHeader: h, Flags: syscall.O_WRONLY}, &out))
		_, s := raw.Write(nil, &fuse.WriteIn{InHeader: h, Fh: out.Fh}, []byte("new"))
		ok(t, "write", s)
		return entry.NodeId, out.Fh
	}
	node, fh := open("a.3mf")
	unlinkDuringLookup(t, raw, root, "a.3mf")
	closeFile(t, raw, node, fh)
	lib.locked(func() {
		if lib.uploads != 0 || len(lib.files) != 0 {
			t.Fatalf("uploads %d files %v", lib.uploads, lib.files)
		}
	})

	// Restored from the library's trash under its ID, it takes writes again, though the
	// kernel still has the node.
	lib.file(10, "a.3mf", 0, []byte("old"))
	restored, fh := open("a.3mf")
	if restored != node {
		t.Fatalf("node %d, want %d again", restored, node)
	}
	closeFile(t, raw, restored, fh)
	if !libraryHas(lib, map[string]string{"0/a.3mf": "new"}) {
		lib.locked(func() { t.Fatalf("%+v", lib.files) })
	}
}

// listed is the root's names as a readdir answers them.
func listed(t *testing.T, root *dir) []string {
	t.Helper()
	stream, errno := root.Readdir(t.Context())
	if errno != 0 {
		t.Fatal(errno)
	}
	defer stream.Close()
	var out []string
	for stream.HasNext() {
		e, errno := stream.Next()
		if errno != 0 {
			t.Fatal(errno)
		}
		out = append(out, e.Name)
	}
	return out
}
