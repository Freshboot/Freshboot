# Programs and code from others

Freshboot is under the Apache License 2.0, see [LICENSE](LICENSE) and [NOTICE](NOTICE). The Docker image also holds software from others, under its own licenses. This page lists it, says where the license texts are in the image, and where to get the source.

Unless it says otherwise, a path below is inside `/usr/share/doc/freshboot` in the image. Every release also has that folder as `freshboot-<version>-licenses.tar.gz`, and a copy of the source of QEMU, ffmpeg, x264 and glibc.

## QEMU

Runs the Windows and Linux machines. It is a separate program that Freshboot starts, not something it is linked with.

- Version 11.1.4, built by [docker/qemu/Dockerfile](docker/qemu/Dockerfile), which has all options and the checksum of the source
- Changed: [docker/qemu/busy.patch](docker/qemu/busy.patch) is applied, and [docker/qemu/freshboot.mak](docker/qemu/freshboot.mak) picks the devices. These two files are all of our changes
- License: GNU General Public License version 2. The text is in `/opt/qemu/share/doc/COPYING`
- Source: https://download.qemu.org/qemu-11.1.4.tar.xz

It comes with firmware that the machines start with, all of it from that source archive:

- EDK II (the UEFI firmware). Its licenses are in `/opt/qemu/share/qemu/edk2-licenses.txt`
- SeaBIOS and SeaVGABIOS (`vgabios-virtio.bin`), GNU Lesser General Public License version 3. Their source is in `roms/seabios` of the archive
- `kvmvapic.bin` and `linuxboot_dma.bin`, GNU General Public License version 2. Their source is in `pc-bios` of the archive

## ffmpeg

Makes the H.264 video of screens and recordings, and cuts clips out of recordings. It is a separate program that Freshboot starts.

- Version 9.1, without changes, built by [docker/ffmpeg/Dockerfile](docker/ffmpeg/Dockerfile), which has all options and the checksum of the source
- License: GNU General Public License version 2 or later, because it is built with x264. The text is in `ffmpeg.txt`
- Source: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz

It is one static program, so it has two libraries from Debian 13 inside it.

x264:

- `x264-version.txt` has the version of your copy
- License: GNU General Public License version 2 or later. Its notices are in `x264.txt`, the text of the license is the same as for ffmpeg
- Source: https://sources.debian.org/src/x264/ and https://snapshot.debian.org/package/x264/

glibc, the C library:

- `glibc-version.txt` has the version of your copy
- License: GNU Lesser General Public License version 2.1 or later. Its notices are in `glibc.txt`
- Source: https://sources.debian.org/src/glibc/ and https://snapshot.debian.org/package/glibc/

## Node.js

Runs the server.

- Version 26.15.1, the program from the official image
- License: MIT, with the licenses of its parts in `node.txt`
- Source: https://nodejs.org/dist/v26.15.1/

## Packages of the server

The server uses packages from npm, listed with their exact versions in [package-lock.json](package-lock.json). They are under the MIT, ISC, BSD and Apache 2.0 licenses, and their license files are next to them in `/opt/freshboot/app/node_modules`. better-sqlite3 has SQLite in it, which is in the public domain.

## Web interface

The page is built from packages listed in [package-lock.json](package-lock.json). Their licenses are in `/opt/freshboot/app/ui/licenses.md`.

- The font is JetBrains Mono, SIL Open Font License 1.1, in `jetbrains-mono.txt`
- The logos of systems are from [Simple Icons](https://simpleicons.org), CC0 1.0. Names and logos belong to their owners

## Go modules

The programs `freshboot-host`, `freshboot-helper`, `freshboot-start` and `freshboot` are linked with the Go standard library and with Go modules, listed with their exact versions in [go/go.mod](go/go.mod). They are under the BSD, MIT, ISC, Apache 2.0 and Mozilla Public License 2.0 licenses. The network of the machines is built with [gVisor](https://gvisor.dev) (Apache 2.0).

Their license files are in `go-modules`, one folder per module. The source of [yamux](https://github.com/hashicorp/yamux), which is under the Mozilla Public License, is at that address, without changes.

## Debian

The image is based on Debian 13. The licenses of its packages are in `/usr/share/doc`, and the source of each version is at https://snapshot.debian.org.

## Downloaded later, not in the image

A host downloads these from their makers when you build a system, under their terms:

- Windows and its drivers: from Microsoft, and the virtio-win drivers from the Fedora project. Freshboot does not activate Windows. Having a license for it is up to you
- Debian, Ubuntu and Fedora: their official images and packages
- Android: Google's emulator and system images, under the Android SDK license, which you accept when you build the system
