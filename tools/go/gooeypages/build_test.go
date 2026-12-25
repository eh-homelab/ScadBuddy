// Package gooeypages_test checks what only a build for the browser shows.
package gooeypages_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The program builds for the browser. No other build of this module reads
// its file.
func TestTheProgramCompiles(t *testing.T) {
	cmd := exec.Command("go", "build", "-o", filepath.Join(t.TempDir(), "pages.wasm"), "./cmd/gooeypages")
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Errorf("%v\n%s", err, out)
	}
}
