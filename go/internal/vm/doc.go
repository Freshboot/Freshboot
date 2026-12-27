// Package vm runs QEMU. It saves a running system once and opens clean copies
// of it in a fraction of a second.
//
// A system has two stages. The installed disk is slow to make and can move to
// another host. The saved state is the memory and devices of the system while it
// ran. It takes about a minute to make and only fits one QEMU, one processor and
// one profile. The Engine makes it again when it no longer fits.
//
// A copy maps the saved memory privately, so the kernel shares every page until
// the copy writes to it. Its disk is a new layer over the saved one.
//
// The package knows nothing about the network rules, the screen or the helper.
// It only hands out the connections those packages work on.
//
// Everything but this file needs Linux.
package vm
