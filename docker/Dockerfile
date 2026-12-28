# syntax=docker/dockerfile:1
# The one image of Freshboot. scripts/build-image.sh builds it: QEMU and ffmpeg
# come from their own folders, see docker-bake.hcl.
#
# Only amd64 can run machines. The arm64 image has the server alone.

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM --platform=$BUILDPLATFORM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS app
WORKDIR /src
COPY package.json package-lock.json .npmrc ./
RUN npm ci --ignore-scripts
COPY tsconfig*.json vite.config.ts index.html authz.json ./
COPY public public
COPY scripts scripts
COPY src src
RUN npm run build \
  && cp node_modules/@fontsource-variable/jetbrains-mono/LICENSE /src/jetbrains-mono.txt
# What the server needs while it runs, without the other systems' programs.
ARG TARGETARCH
RUN npm ci --omit=dev --ignore-scripts \
  && cd node_modules/better-sqlite3 \
  && rm -rf deps src \
  && find prebuilds -type f ! -name "linux-$(echo "$TARGETARCH" | sed s/amd64/x64/).node" -delete \
  && mv /src/node_modules /src/dist/

FROM --platform=$BUILDPLATFORM golang:1.27.5-trixie@sha256:9e90ede802d84ae4c908cea5ebd9751386bd5c925d94e51c45b38844341e4e50 AS go
WORKDIR /src/go
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY package.json ../
COPY go ./
ARG TARGETARCH
ENV CGO_ENABLED=0
COPY scripts/go-licenses.sh ../scripts/
RUN sh ../scripts/go-licenses.sh /out/licenses
RUN version=$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../package.json) \
  && build() { go build -trimpath -ldflags "-s -w -X github.com/Freshboot/Freshboot/go/internal/version.Version=$version" "$@"; } \
  && mkdir -p /out/server /out/host \
  && GOARCH=$TARGETARCH build -o /out/server/ ./cmd/freshboot-start \
  && GOARCH=$TARGETARCH build -o /out/host/ ./cmd/freshboot-host \
  && GOARCH=amd64 build -o /out/host/freshboot-helper-linux-amd64 ./cmd/freshboot-helper \
  && GOOS=windows GOARCH=amd64 build -o /out/host/freshboot-helper-windows-amd64.exe ./cmd/freshboot-helper \
  && for target in linux-amd64 linux-arm64 darwin-amd64 darwin-arm64 windows-amd64.exe windows-arm64.exe; do \
    os=${target%%-*} arch=${target#*-} \
    && GOOS=$os GOARCH=${arch%.exe} build -o /out/downloads/freshboot-$target ./cmd/freshboot || exit 1; \
  done

FROM base AS server
LABEL org.opencontainers.image.title=Freshboot
LABEL org.opencontainers.image.description="Test your app on brand new computers and phones, right in your browser."
LABEL org.opencontainers.image.source=https://github.com/Freshboot/Freshboot
LABEL org.opencontainers.image.licenses=Apache-2.0
ENV PATH=/opt/freshboot/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
ENV NODE_ENV=production
COPY LICENSE NOTICE THIRD_PARTY.md /usr/share/doc/freshboot/
COPY --from=node /usr/local/LICENSE /usr/share/doc/freshboot/node.txt
# The licenses of the Go modules in the programs and of the font in the page.
COPY --from=go /out/licenses /usr/share/doc/freshboot/go-modules
COPY --from=app /src/jetbrains-mono.txt /usr/share/doc/freshboot/
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=app /src/dist /opt/freshboot/app
# The command line tool for every system, offered at /downloads.
COPY --from=go /out/downloads /opt/freshboot/app/downloads
COPY --chmod=755 docker/freshboot-server /opt/freshboot/bin/
COPY --from=go /out/server /opt/freshboot/bin
EXPOSE 8400
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=1s CMD ["freshboot-start", "health"]
ENTRYPOINT ["freshboot-start"]

FROM server AS image-arm64
# Node needs it there. Copied, so nothing has to run on the other processor.
COPY --from=node /usr/lib/aarch64-linux-gnu/libatomic.so.1 /usr/lib/aarch64-linux-gnu/
ENV FRESHBOOT_MODE=server

FROM server AS image-amd64
# For QEMU, the same as at the end of docker/qemu/Dockerfile, the certificates
# for downloads, and what the Android emulator links to. The emulator itself is
# not in here: Google only allows to download it from them.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates libglib2.0-0t64 libpixman-1-0 libseccomp2 libx11-6 libxext6 libzstd1 zlib1g \
  && rm -rf /var/lib/apt/lists/* /var/cache/* /var/log/*
COPY --from=qemu /opt/qemu /opt/qemu
COPY --from=ffmpeg /ffmpeg /opt/freshboot/bin/
COPY --from=ffmpeg /licenses /usr/share/doc/freshboot
COPY --from=go /out/host /opt/freshboot/bin

FROM image-${TARGETARCH}
