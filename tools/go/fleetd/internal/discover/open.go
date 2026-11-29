package discover

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// errNotRegular is a path that is a symlink, or not a regular file, at open time.
var errNotRegular = errors.New("not a regular file")

// Refused is whether an Open error says the file is gone, is a symlink, has a symlinked dir
// under its root, or is not a regular file, rather than an I/O failure.
func Refused(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) ||
		errors.Is(err, errNotRegular)
}

// Open opens a scanned file for reading and follows no symlink: each dir from f.Root down is
// opened relative to the one above with O_NOFOLLOW, and the file must be a regular file. A
// file swapped for a symlink, or a dir under f.Root swapped for one, since the scan is
// refused. A File with no Root has only its last component checked.
func Open(f File) (*os.File, error) {
	if f.Root == "" {
		return openLeaf(unix.AT_FDCWD, f.Abs, f.Abs)
	}
	rel, err := filepath.Rel(f.Root, f.Abs)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, "../") || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("%s is not under %s", f.Abs, f.Root)
	}
	dir, err := unix.Open(f.Root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: f.Root, Err: err}
	}
	parts := strings.Split(rel, "/")
	for _, name := range parts[:len(parts)-1] {
		next, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
		_ = unix.Close(dir)
		if err != nil {
			return nil, &os.PathError{Op: "open", Path: f.Abs, Err: err}
		}
		dir = next
	}
	defer unix.Close(dir)
	return openLeaf(dir, parts[len(parts)-1], f.Abs)
}

// openLeaf opens name in dir with O_NOFOLLOW and O_NONBLOCK (a FIFO never blocks) and keeps
// it only when it is a regular file.
func openLeaf(dir int, name, abs string) (*os.File, error) {
	fd, err := unix.Openat(dir, name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: abs, Err: err}
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Mode&unix.S_IFMT != unix.S_IFREG {
		_ = unix.Close(fd)
		return nil, &os.PathError{Op: "open", Path: abs, Err: errNotRegular}
	}
	return os.NewFile(uintptr(fd), abs), nil
}
