// Package statefile writes the files fleetd keeps across a restart in its --state-dir.
package statefile

import (
	"os"
	"path/filepath"
)

// Write writes b to path, mode 0600, whole or not at all: a reader never sees half of it. It makes
// path's dir, mode 0700, when there is none.
func Write(path string, b []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
