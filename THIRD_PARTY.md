# Programs from others

Freshboot is under the Apache License 2.0. These programs come with it in the Docker image. They are separate programs with their own licenses. Freshboot starts them and is not linked with them.

Their licenses are in the image, in `/usr/share/doc/freshboot` when nothing else is said here. The packages of Debian 13 in it have theirs in `/usr/share/doc`, and the packages of the server in `/opt/freshboot/app/node_modules`.

## QEMU

Runs the Windows and Linux machines.

- Version 11.1.4, without changes, built by [docker/qemu/Dockerfile](docker/qemu/Dockerfile), which has all options and the checksum of the source
- License: GNU General Public License version 2. The text is in `/opt/qemu/share/doc/COPYING`
- Source: https://download.qemu.org/qemu-11.1.4.tar.xz

Its firmware for machines is EDK II. Its licenses are in `/opt/qemu/share/qemu/edk2-licenses.txt`.

## Node.js

Runs the server.

- Version 26.15.1, the program from the official image
- License: MIT, with the licenses of its parts in `node.txt`
- Source: https://nodejs.org/dist/v26.15.1/

## ffmpeg

Makes the H.264 video of screens and recordings, and cuts clips out of recordings.

- Version 9.1, without changes, built by [docker/ffmpeg/Dockerfile](docker/ffmpeg/Dockerfile), which has all options and the checksum of the source
- License: GNU General Public License version 2 or later, because it is built with x264. The text is in `ffmpeg.txt`
- Source: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz

It contains x264.

- Version 2:0.164.3108+git31e19f9-2 of Debian 13. `x264-version.txt` has the version of your copy
- License: GNU General Public License version 2 or later. Its notices are in `x264.txt`, the text is the same as for ffmpeg
- Source: https://sources.debian.org/src/x264/ and https://snapshot.debian.org/package/x264/

The build also puts the C library of Debian 13 into the program. glibc is under the GNU Lesser General Public License version 2.1 or later, and its source is at https://sources.debian.org/src/glibc/.
