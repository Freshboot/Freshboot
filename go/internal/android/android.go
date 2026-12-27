// Package android runs phones and tablets with Google's emulator. Its machines
// implement host.Machine, the same as those QEMU runs, so the rest of the host
// can't tell them apart.
//
// There is no helper inside a phone. Install, launch, logs and files go through
// adb and the emulator's gRPC service, both only reachable for this program.
package android
