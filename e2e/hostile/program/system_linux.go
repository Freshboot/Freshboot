package main

import (
	"debug/elf"
	"os"
	"sync/atomic"
	"unsafe"
)

func aligned(size int) []byte {
	b := make([]byte, size+4096)
	skip := 4096 - int(uintptr(unsafe.Pointer(&b[0]))%4096)
	return b[skip : skip+size]
}

// memory reads all of the memory through the kernel. Holes give errors.
func memory(hash string, hits, size *atomic.Int64) error {
	core, err := elf.Open("/proc/kcore")
	if err != nil {
		return err
	}
	defer func() { _ = core.Close() }()
	file, err := os.Open("/proc/kcore")
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	for _, part := range core.Progs {
		// The parts with a real address are the memory. The others show the same
		// again, or are much bigger than it is.
		if part.Type == elf.PT_LOAD && part.Paddr != ^uint64(0) && part.Filesz < 1<<40 {
			look(file, int64(part.Off), int64(part.Off+part.Filesz), hash, hits, size)
		}
	}
	return nil
}
