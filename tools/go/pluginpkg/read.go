package pluginpkg

import (
	"io"
	"os"
)

// readKind is what readRegular found at a path.
type readKind int

const (
	readOK         readKind = iota
	readNotRegular          // a FIFO, device, directory, symbolic link or other entry
	readTooLarge            // over MaxFileBytes
	readFailed              // the open or the read failed
)

// readRegular reads the file at p when it is a regular file within MaxFileBytes. The
// decision is made on the open handle, not on the name, so a file swapped after a check
// of the name cannot get past it: the open does not block (O_NONBLOCK on unix, where a
// FIFO's open would wait for a writer) and does not follow a symbolic link (O_NOFOLLOW),
// Fstat of the handle refuses anything but a regular file within the cap, and the read
// stops one byte past the cap in case the file grows.
func readRegular(p string) ([]byte, readKind, error) {
	data, _, kind, err := readRegularMode(p)
	return data, kind, err
}

// readRegularMode is readRegular with the mode of the handle it read, so a caller that
// records the mode pairs it with the same file's bytes.
func readRegularMode(p string) ([]byte, os.FileMode, readKind, error) {
	f, err := os.OpenFile(p, os.O_RDONLY|openFlags, 0)
	if err != nil {
		if isSymlinkLoop(err) {
			return nil, 0, readNotRegular, err
		}
		return nil, 0, readFailed, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, readFailed, err
	}
	if !info.Mode().IsRegular() {
		return nil, 0, readNotRegular, nil
	}
	if info.Size() > MaxFileBytes {
		return nil, 0, readTooLarge, nil
	}
	data, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, 0, readFailed, err
	}
	if len(data) > MaxFileBytes {
		return nil, 0, readTooLarge, nil
	}
	return data, info.Mode(), readOK, nil
}
