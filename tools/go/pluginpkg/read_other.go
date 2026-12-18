//go:build !unix

package pluginpkg

// openFlags: no extra flags off unix. Fstat of the handle still refuses anything but a
// regular file.
const openFlags = 0

func isSymlinkLoop(error) bool { return false }
