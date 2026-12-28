//go:build !linux

package screen

import "os"

func widen(*os.File) {}
