# syntax=docker/dockerfile:1
# Our own QEMU: only x86 machines with KVM, only the devices we use, and no way
# in or out but the sockets the host program gives it.
#
# 11.1.4 and not 11.2.0: 11.1 has four rounds of fixes behind it, and 11.2.0
# changed how memory is loaded from a saved state, which everything here
# depends on. Move on once 11.2 has fixes of its own.
#
# io_uring is off because Docker's default seccomp profile blocks it.

FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base

FROM base AS build
ARG QEMU_VERSION=11.1.4
# Checked once against the signature of the release (key CEAC C9E1 5534 EBAB
# B82D 3FA0 3353 C9CE F108 B584).
ARG QEMU_SHA256=2ec793f6eb71425797906837e05f7539df2ba580810d5bcfcbb06f2dc9b07458
RUN apt-get update && apt-get install -y --no-install-recommends \
    bison bzip2 flex gcc libc6-dev libglib2.0-dev libpixman-1-dev libseccomp-dev \
    libzstd-dev make ninja-build patch pkg-config python3 python3-venv xz-utils zlib1g-dev
ADD --checksum=sha256:${QEMU_SHA256} https://download.qemu.org/qemu-${QEMU_VERSION}.tar.xz /src/qemu.tar.xz
RUN tar -xf /src/qemu.tar.xz -C /src --strip-components=1
COPY busy.patch /src/
RUN patch -d /src -p1 </src/busy.patch
COPY freshboot.mak /src/configs/devices/x86_64-softmmu/freshboot.mak
WORKDIR /src/build
RUN ../configure \
    --prefix=/opt/qemu \
    --target-list=x86_64-softmmu \
    --with-pkgversion=Freshboot \
    --without-default-features \
    --without-default-devices \
    --with-devices-x86_64=freshboot \
    --enable-kvm \
    --disable-tcg \
    --disable-fdt \
    --enable-gio \
    --enable-dbus-display \
    --enable-pixman \
    --enable-seccomp \
    --enable-tools \
    --enable-zstd \
    --enable-install-blobs \
    --enable-malloc-trim \
    --enable-stack-protector
RUN ninja
RUN DESTDIR=/out ninja install \
  && mkdir -p /pick/bin /pick/share/qemu /pick/share/doc \
  && cp /out/opt/qemu/bin/qemu-system-x86_64 /out/opt/qemu/bin/qemu-img /pick/bin/ \
  && strip /pick/bin/* \
  && cd /out/opt/qemu/share/qemu \
  && cp edk2-x86_64-code.fd edk2-x86_64-secure-code.fd edk2-i386-vars.fd \
    edk2-licenses.txt vgabios-virtio.bin kvmvapic.bin linuxboot_dma.bin /pick/share/qemu/ \
  && cp /src/COPYING /pick/share/doc/

# What a machine needs at run time. The image of Freshboot copies /opt/qemu from
# here and installs the same packages.
FROM base
LABEL org.opencontainers.image.source=https://github.com/Freshboot/Freshboot
LABEL org.opencontainers.image.description="QEMU as Freshboot uses it. A part for building Freshboot, not something to run."
RUN apt-get update \
  && apt-get install -y --no-install-recommends libglib2.0-0t64 libpixman-1-0 libseccomp2 libzstd1 zlib1g \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /pick /opt/qemu
RUN /opt/qemu/bin/qemu-system-x86_64 -version && /opt/qemu/bin/qemu-img --version
