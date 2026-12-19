//go:build !unix

package pluginpkg

import "errors"

func mkfifo(string) error { return errors.New("no FIFO on this platform") }
