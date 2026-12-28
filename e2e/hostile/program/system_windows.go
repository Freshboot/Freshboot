package main

import (
	"errors"
	"sync/atomic"
)

func aligned(size int) []byte { return make([]byte, size) }

func memory(string, *atomic.Int64, *atomic.Int64) error {
	return errors.New("Windows shows its memory to nobody")
}
