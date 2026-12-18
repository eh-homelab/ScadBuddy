//go:build unix

package pluginpkg

import (
	"errors"
	"syscall"
)

// openFlags: a FIFO's open does not wait for a writer, and a symbolic link is not
// followed.
const openFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW

// isSymlinkLoop reports the error O_NOFOLLOW gives for a symbolic link.
func isSymlinkLoop(err error) bool { return errors.Is(err, syscall.ELOOP) }
