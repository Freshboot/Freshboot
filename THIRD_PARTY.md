# Programs from others

Freshboot is under the Apache License 2.0. These programs come with it in the Docker image. They are separate programs with their own licenses. Freshboot starts them and is not linked with them.

## ffmpeg

Makes the H.264 video of screens and recordings.

- Version 9.1, without changes, built by [docker/ffmpeg/Dockerfile](docker/ffmpeg/Dockerfile), which has all options and the checksum of the source
- License: GNU General Public License version 2 or later, because it is built with x264. The text is in `ffmpeg.txt`, next to the program in the image that build makes
- Source: https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz

It contains x264.

- Version 2:0.164.3108+git31e19f9-2 of Debian 13. `x264-version.txt` has the version of your copy
- License: GNU General Public License version 2 or later. Its notices are in `x264.txt`, the text is the same as for ffmpeg
- Source: https://sources.debian.org/src/x264/ and https://snapshot.debian.org/package/x264/

The build also puts the C library of Debian 13 into the program. glibc is under the GNU Lesser General Public License version 2.1 or later, and its source is at https://sources.debian.org/src/glibc/.
