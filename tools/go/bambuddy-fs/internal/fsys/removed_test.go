package fsys

import (
	"context"
	"slices"
	"syscall"
	"testing"
	"time"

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

// openWrite looks up name, opens it for writing and writes "new" to it.
func openWrite(t *testing.T, raw fuse.RawFileSystem, name string) (node, fh uint64) {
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
	node, fh := openWrite(t, raw, "a.3mf")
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
	restored, fh := openWrite(t, raw, "a.3mf")
	if restored != node {
		t.Fatalf("node %d, want %d again", restored, node)
	}
	closeFile(t, raw, restored, fh)
	if !libraryHas(lib, map[string]string{"0/a.3mf": "new"}) {
		lib.locked(func() { t.Fatalf("%+v", lib.files) })
	}
}

func TestAFileRestoredWhileItsRemovedWriteIsOpenIsUploaded(t *testing.T) {
	for name, opts := range map[string]Options{"no cached listings": {}, "cached listings": {TTL: time.Hour}} {
		t.Run(name, func(t *testing.T) {
			lib := newFakeLibrary()
			lib.file(10, "a.3mf", 0, []byte("old"))
			raw, root := bridge(t, lib, opts)
			node, first := openWrite(t, raw, "a.3mf")
			unlinkDuringLookup(t, raw, root, "a.3mf")

			// The library restores it from its trash under its ID before the first handle is closed.
			lib.file(10, "a.3mf", 0, []byte("old"))
			restored, second := openWrite(t, raw, "a.3mf")
			if restored != node {
				t.Fatalf("node %d, want %d again", restored, node)
			}
			closeFile(t, raw, restored, second)
			closeFile(t, raw, node, first)
			if !libraryHas(lib, map[string]string{"0/a.3mf": "new"}) {
				lib.locked(func() { t.Fatalf("%+v", lib.files) })
			}
		})
	}
}

// renameDuringLookup renames from over to while a lookup of to is in flight, as
// unlinkDuringLookup does for an unlink.
func renameDuringLookup(t *testing.T, raw fuse.RawFileSystem, root *dir, from, to string) {
	t.Helper()
	found := root.GetChild(to)
	if found == nil {
		t.Fatalf("no node for %s", to)
	}
	ok(t, "rename", raw.Rename(nil, &fuse.RenameIn{InHeader: atRoot, Newdir: fuse.FUSE_ROOT_ID}, from, to))
	root.AddChild(to, found, true)
}

func TestAFileReplacedByARenameDuringALookupIsNotUploaded(t *testing.T) {
	t.Run("a stored file over it", func(t *testing.T) {
		lib := newFakeLibrary()
		lib.file(10, "a.3mf", 0, []byte("old"))
		lib.file(11, "b.3mf", 0, []byte("other"))
		raw, root := bridge(t, lib, Options{})
		node, fh := openWrite(t, raw, "a.3mf")
		ok(t, "lookup", raw.Lookup(nil, &atRoot, "b.3mf", &fuse.EntryOut{}))
		renameDuringLookup(t, raw, root, "b.3mf", "a.3mf")
		closeFile(t, raw, node, fh)
		if !libraryHas(lib, map[string]string{"0/a.3mf": "other"}) {
			lib.locked(func() { t.Fatalf("%+v", lib.files) })
		}
	})
	t.Run("a queued file over it", func(t *testing.T) {
		lib := newFakeLibrary()
		lib.file(10, "a.3mf", 0, []byte("old"))
		raw, root := bridge(t, lib, Options{WriteBack: true})
		node, fh := openWrite(t, raw, "a.3mf")
		var saved fuse.CreateOut
		ok(t, "create", raw.Create(nil, &fuse.CreateIn{InHeader: atRoot, Flags: syscall.O_WRONLY}, "b.3mf", &saved))
		_, s := raw.Write(nil, &fuse.WriteIn{InHeader: fuse.InHeader{NodeId: saved.NodeId}, Fh: saved.Fh}, []byte("other"))
		ok(t, "write", s)
		closeFile(t, raw, saved.NodeId, saved.Fh)
		renameDuringLookup(t, raw, root, "b.3mf", "a.3mf")
		closeFile(t, raw, node, fh)
		if n, size := root.tree.unsent.totals(); n != 1 || size != int64(len("other")) {
			t.Errorf("%d queued writes of %d bytes, want the renamed one alone", n, size)
		}
	})
}

// openNode opens a node the kernel has for writing, with no lookup, as open("/proc/<pid>/fd/<n>")
// does, and writes "again" to it.
func openNode(t *testing.T, raw fuse.RawFileSystem, node uint64) (fh uint64) {
	t.Helper()
	var out fuse.OpenOut
	h := fuse.InHeader{NodeId: node}
	ok(t, "open", raw.Open(nil, &fuse.OpenIn{InHeader: h, Flags: syscall.O_WRONLY}, &out))
	_, s := raw.Write(nil, &fuse.WriteIn{InHeader: h, Fh: out.Fh}, []byte("again"))
	ok(t, "write", s)
	return out.Fh
}

func TestARemovedFileOpenedAgainThroughItsHandleIsNotUploaded(t *testing.T) {
	for name, c := range map[string]struct {
		remove func(*testing.T, fuse.RawFileSystem, *dir)
		want   map[string]string
	}{
		"replaced by a rename": {func(t *testing.T, raw fuse.RawFileSystem, root *dir) {
			renameDuringLookup(t, raw, root, "b.3mf", "a.3mf")
		}, map[string]string{"0/a.3mf": "other"}},
		"unlinked": {func(t *testing.T, raw fuse.RawFileSystem, root *dir) {
			unlinkDuringLookup(t, raw, root, "a.3mf")
		}, map[string]string{"0/b.3mf": "other"}},
	} {
		for ttl, opts := range map[string]Options{"no cached listings": {}, "cached listings": {TTL: time.Hour}} {
			t.Run(name+", "+ttl, func(t *testing.T) {
				lib := newFakeLibrary()
				lib.file(10, "a.3mf", 0, []byte("old"))
				lib.file(11, "b.3mf", 0, []byte("other"))
				raw, root := bridge(t, lib, opts)
				node, first := openWrite(t, raw, "a.3mf")
				ok(t, "lookup", raw.Lookup(nil, &atRoot, "b.3mf", &fuse.EntryOut{}))
				c.remove(t, raw, root)
				second := openNode(t, raw, node)
				closeFile(t, raw, node, first)
				closeFile(t, raw, node, second)
				if !libraryHas(lib, c.want) {
					lib.locked(func() { t.Fatalf("%+v", lib.files) })
				}
			})
		}
	}
}

// uploadedDuringDelete is a library in which another file takes the name of the deleted file id
// before the delete is answered.
type uploadedDuringDelete struct {
	*fakeLibrary
	id   int
	then func()
}

func (l uploadedDuringDelete) DeleteFiles(ctx context.Context, ids ...int) error {
	err := l.fakeLibrary.DeleteFiles(ctx, ids...)
	if slices.Contains(ids, l.id) {
		l.then()
	}
	return err
}

func TestAFileThatTookAnUnlinkedNameDuringTheUnlinkIsUploaded(t *testing.T) {
	lib := newFakeLibrary()
	lib.file(10, "a.3mf", 0, []byte("old"))
	var raw fuse.RawFileSystem
	var node, fh uint64
	raw, _ = bridge(t, uploadedDuringDelete{lib, 10, func() {
		lib.file(12, "a.3mf", 0, []byte("own"))
		node, fh = openWrite(t, raw, "a.3mf")
	}}, Options{})
	ok(t, "lookup", raw.Lookup(nil, &atRoot, "a.3mf", &fuse.EntryOut{}))
	ok(t, "unlink", raw.Unlink(nil, &atRoot, "a.3mf"))
	var entry fuse.EntryOut
	ok(t, "lookup", raw.Lookup(nil, &atRoot, "a.3mf", &entry))
	if entry.NodeId != node {
		t.Fatalf("node %d, want %d again", entry.NodeId, node)
	}
	closeFile(t, raw, node, fh)
	if !libraryHas(lib, map[string]string{"0/a.3mf": "new"}) {
		lib.locked(func() { t.Fatalf("%+v", lib.files) })
	}
}

// The library refuses to delete a file a queued print uses, so the rename over it is EIO and the
// file stays. What was written to it is sent when it is closed.
func TestAFileKeepsItsWriteWhenARenameOverItFails(t *testing.T) {
	lib := newFakeLibrary()
	lib.file(10, "a.3mf", 0, []byte("old"))
	lib.file(11, "b.3mf", 0, []byte("other"))
	lib.busy[10] = true
	raw, _ := bridge(t, lib, Options{})
	node, fh := openWrite(t, raw, "a.3mf")
	if s := raw.Rename(nil, &fuse.RenameIn{InHeader: atRoot, Newdir: fuse.FUSE_ROOT_ID}, "b.3mf", "a.3mf"); s != fuse.EIO {
		t.Fatalf("rename: %v", s)
	}
	closeFile(t, raw, node, fh)
	lib.locked(func() {
		if lib.uploads != 1 {
			t.Errorf("uploads %d", lib.uploads)
		}
	})
}

// A queued file is shown again when the library refuses the write that was renamed over it, and
// then it takes writes again.
func TestAQueuedFileTakesWritesOnceItsReplacementIsRefused(t *testing.T) {
	lib := newFakeLibrary()
	raw, _ := bridge(t, lib, Options{})
	create := func(name string) (uint64, uint64) {
		t.Helper()
		var out fuse.CreateOut
		ok(t, "create", raw.Create(nil, &fuse.CreateIn{InHeader: atRoot, Flags: syscall.O_WRONLY}, name, &out))
		return out.NodeId, out.Fh
	}
	lib.locked(func() { lib.failUploads = 1 })
	made, fh := create("a.3mf")
	closeFile(t, raw, made, fh)
	raw.Forget(made, 1)
	// The node that a lookup makes for the queued file stays its node.
	var queued fuse.EntryOut
	ok(t, "lookup", raw.Lookup(nil, &atRoot, "a.3mf", &queued))
	over, fh := create("b.3mf")
	ok(t, "rename", raw.Rename(nil, &fuse.RenameIn{InHeader: atRoot, Newdir: fuse.FUSE_ROOT_ID}, "b.3mf", "a.3mf"))
	lib.locked(func() { lib.failUploads, lib.failStatus = 2, 413 })
	h := fuse.InHeader{NodeId: over}
	if s := raw.Flush(nil, &fuse.FlushIn{InHeader: h, Fh: fh}); s.Ok() {
		t.Fatal("the library took the write")
	}
	raw.Release(nil, &fuse.ReleaseIn{InHeader: h, Fh: fh})

	again, fh := openWrite(t, raw, "a.3mf")
	if again != queued.NodeId {
		t.Fatalf("node %d, want %d again", again, queued.NodeId)
	}
	closeFile(t, raw, again, fh)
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
