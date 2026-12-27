# A small ffmpeg that turns raw pictures into H.264 and nothing else. The host
# starts it as a separate program, see go/internal/screen/encoder.go.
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

# Raw pictures in, scale to change the colors, H.264 out through two pipes. No
# network and no other formats, so there is little that could be attacked.
RUN ./configure \
    --disable-everything --disable-autodetect --disable-network --disable-doc \
    --disable-debug --disable-ffplay --disable-ffprobe \
    --enable-gpl --enable-libx264 \
    --enable-demuxer=rawvideo --enable-decoder=rawvideo --enable-encoder=libx264 \
    --enable-muxer=tee,data,framecrc --enable-protocol=pipe --enable-filter=scale,format \
    --pkg-config-flags=--static --extra-ldflags=-static \
  && make -j"$(nproc)" ffmpeg \
  && strip ffmpeg \
  && ./ffmpeg -hide_banner -encoders | grep -q libx264

RUN mkdir -p /out/licenses \
  && cp ffmpeg /out/ \
  && cp COPYING.GPLv2 /out/licenses/ffmpeg.txt \
  && cp /usr/share/doc/libx264-dev/copyright /out/licenses/x264.txt \
  && dpkg-query -W -f '${source:Package} ${source:Version}\n' libx264-dev > /out/licenses/x264-version.txt

FROM scratch
COPY --from=build /out/ /
