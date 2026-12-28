# A small ffmpeg that does two things: turn raw pictures into H.264 for the host
# (go/internal/screen/encoder.go), and cut a piece out of an MP4 recording for
# the server (src/backend/results/clip.ts). Both start it as a separate program.
# Its license and where its source is are in THIRD_PARTY.md.
#
#   docker build -o out docker/ffmpeg
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS build

ARG FFMPEG_VERSION=9.1
# Of ffmpeg-9.1.tar.xz, whose signature was checked with the key of the project,
# FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8.
ARG FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates curl gcc libc6-dev libx264-dev make nasm pkg-config xz-utils

WORKDIR /src
RUN curl -fsSLo ffmpeg.tar.xz "https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz" \
  && echo "${FFMPEG_SHA256}  ffmpeg.tar.xz" | sha256sum -c \
  && tar -xf ffmpeg.tar.xz --strip-components=1

# Raw pictures in, scale to change the colors, H.264 out through two pipes. For
# clips, MP4 files in and out without encoding again. No network and no other
# formats, so there is little that could be attacked. The last lines cut a clip
# to check that the options are enough.
RUN ./configure \
    --disable-everything --disable-autodetect --disable-network --disable-doc \
    --disable-debug --disable-ffplay --disable-ffprobe \
    --enable-gpl --enable-libx264 \
    --enable-demuxer=rawvideo,mov --enable-decoder=rawvideo --enable-encoder=libx264 \
    --enable-muxer=tee,data,framecrc,mp4 --enable-protocol=pipe,file --enable-filter=scale,format \
    --pkg-config-flags=--static --extra-ldflags=-static \
  && make -j"$(nproc)" ffmpeg \
  && strip ffmpeg \
  && ./ffmpeg -hide_banner -encoders | grep -q libx264 \
  && head -c 184320 /dev/zero | ./ffmpeg -v error -f rawvideo -pix_fmt yuv420p -s 64x64 -r 15 -i pipe:0 \
    -c:v libx264 -g 15 -movflags frag_keyframe+empty_moov -f mp4 whole.mp4 \
  && ./ffmpeg -v error -protocol_whitelist file -f mov -ss 1 -i whole.mp4 -t 1 -map 0 -c copy \
    -movflags +faststart -f mp4 clip.mp4 \
  && test -s clip.mp4

RUN mkdir -p /out/licenses \
  && cp ffmpeg /out/ \
  && cp COPYING.GPLv2 /out/licenses/ffmpeg.txt \
  && cp /usr/share/doc/libx264-dev/copyright /out/licenses/x264.txt \
  && dpkg-query -W -f '${source:Package} ${source:Version}\n' libx264-dev > /out/licenses/x264-version.txt \
  && cp /usr/share/doc/libc6-dev/copyright /out/licenses/glibc.txt \
  && dpkg-query -W -f '${source:Package} ${source:Version}\n' libc6-dev > /out/licenses/glibc-version.txt

FROM scratch
COPY --from=build /out/ /
