#!/usr/bin/env bash
# Makes the small packages the file reader tests use, with the real tools.
# Debian: apt install dpkg-dev rpm wixl squashfs-tools nsis flatpak aapt
#         android-framework-res zip
# The results are committed, so tests need none of these.
set -euo pipefail

out="$(cd "$(dirname "$0")/.." && pwd)/src/backend/tests/apps/fixtures/files"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
export SOURCE_DATE_EPOCH=1700000000
cd "$work"

# A 1x1 picture, and a few bytes that stand for a program.
base64 -d >icon.png <<'EOF'
iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMwLfnwHwAFFAKZ+GAOcQAAAABJRU5ErkJggg==
EOF
printf '#!/bin/sh\necho hello\n' >hello

cat >hello.desktop <<'EOF'
[Desktop Entry]
Type=Application
Name=Hello Tool
Name[de]=Hallo
Exec=hello
Icon=hello
EOF

tree() {
  install -D -m 755 hello "$1/usr/bin/hello"
  install -D -m 644 hello.desktop "$1/usr/share/applications/hello.desktop"
  install -D -m 644 icon.png "$1/usr/share/icons/hicolor/128x128/apps/hello.png"
}

# deb
tree deb
mkdir deb/DEBIAN
cat >deb/DEBIAN/control <<'EOF'
Package: hello-tool
Version: 1.2.3
Architecture: amd64
Depends: libc6 (>= 2.34), libc6 (>= 2.4)
Maintainer: Nobody <nobody@example.com>
Description: says hello
EOF
dpkg-deb --root-owner-group -Zxz --build deb "$out/hello.deb" >/dev/null

# rpm
tree rpmroot
cat >hello.spec <<EOF
Name: hello-tool
Version: 1.2.3
Release: 1
Summary: says hello
License: MIT
BuildArch: x86_64
AutoReqProv: no
Requires: libc.so.6(GLIBC_2.34)(64bit)
%description
says hello
%install
cp -a $work/rpmroot/. %{buildroot}/
%files
/usr
EOF
rpmbuild -bb --define "_topdir $work/rpm" --define "_binary_payload w9.zstdio" \
  --define "__os_install_post %{nil}" hello.spec >/dev/null 2>&1
cp rpm/RPMS/x86_64/*.rpm "$out/hello.rpm"

# msi
cat >hello.wxs <<'EOF'
<?xml version="1.0"?>
<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">
  <Product Id="*" Name="Hello Tool" Language="1033" Version="1.2.3"
           Manufacturer="Nobody" UpgradeCode="12345678-1234-1234-1234-123456789012">
    <Package InstallerVersion="200" Compressed="yes" />
    <Media Id="1" Cabinet="a.cab" EmbedCab="yes" />
    <Icon Id="hello.ico" SourceFile="icon.ico" />
    <Property Id="ARPPRODUCTICON" Value="hello.ico" />
    <Directory Id="TARGETDIR" Name="SourceDir">
      <Directory Id="ProgramFiles64Folder">
        <Directory Id="INSTALLDIR" Name="Hello">
          <Component Id="Main" Guid="12345678-1234-1234-1234-123456789013" Win64="yes">
            <File Id="Hello" Name="hello.cmd" Source="hello" KeyPath="yes" />
          </Component>
        </Directory>
      </Directory>
    </Directory>
    <Feature Id="All"><ComponentRef Id="Main" /></Feature>
  </Product>
</Wix>
EOF
# An ico file that holds the picture.
{
  printf '\0\0\1\0\1\0\1\1\0\0\1\0\40\0'
  printf "\\$(printf '%03o' "$(stat -c %s icon.png)")\\0\\0\\0\\26\\0\\0\\0"
  cat icon.png
} >icon.ico
wixl -a x64 -o "$out/hello.msi" hello.wxs

# snap
tree snap
mkdir -p snap/meta/gui
cp icon.png snap/meta/gui/icon.png
cat >snap/meta/snap.yaml <<'EOF'
name: hello-tool
title: Hello Tool
version: '1.2.3'
base: core24
architectures:
  - amd64
EOF
mksquashfs snap "$out/hello.snap" -comp xz -all-root -noappend -quiet -no-progress >/dev/null

# AppImage: an ELF header that says where the file system starts, then it.
mkdir appdir
cp icon.png appdir/hello.png
sed '/^Exec/a X-AppImage-Version=1.2.3' hello.desktop >appdir/hello.desktop
ln -s hello.png appdir/.DirIcon
mksquashfs appdir app.squashfs -comp zstd -all-root -noappend -quiet -no-progress >/dev/null
{
  printf '\177ELF\2\1\1\0AI\2\0\0\0\0\0'
  printf '\2\0\76\0\1\0\0\0'
  head -c 16 /dev/zero
  # e_shoff 128, e_shentsize 64, e_shnum 2
  printf '\200\0\0\0\0\0\0\0\0\0\0\0\100\0\0\0\0\0\100\0\2\0\0\0'
  head -c $((128 + 64 * 2 - 64)) /dev/zero
  cat app.squashfs
} >"$out/hello.AppImage"

# flatpak
mkdir -p flat/files/bin flat/export
cp hello flat/files/bin/hello
cat >flat/metadata <<'EOF'
[Application]
name=com.example.Hello
runtime=org.freedesktop.Platform/x86_64/24.08
command=hello
EOF
flatpak build-export --arch=x86_64 repo flat >/dev/null
flatpak build-bundle --arch=x86_64 repo "$out/hello.flatpak" com.example.Hello >/dev/null

# nsis
cat >hello.nsi <<'EOF'
Unicode true
Name "Hello Tool"
OutFile "setup.exe"
SetCompressor /SOLID lzma
VIProductVersion "1.2.3.0"
VIAddVersionKey "ProductName" "Hello Tool"
VIAddVersionKey "ProductVersion" "1.2.3"
VIAddVersionKey "FileVersion" "1.2.3"
VIAddVersionKey "FileDescription" "Hello Tool Setup"
Section
SectionEnd
EOF
makensis -V1 hello.nsi >/dev/null
cp setup.exe "$out/hello-setup.exe"

# apk
mkdir -p apk/res/mipmap-xhdpi apk/res/values apk/lib/x86_64
cp icon.png apk/res/mipmap-xhdpi/ic_launcher.png
cp hello apk/lib/x86_64/libhello.so
cat >apk/res/values/strings.xml <<'EOF'
<resources><string name="app_name">Hello Tool</string></resources>
EOF
cat >apk/AndroidManifest.xml <<'EOF'
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.example.hello" android:versionCode="7" android:versionName="1.2.3">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="35" />
  <application android:label="@string/app_name" android:icon="@mipmap/ic_launcher" />
</manifest>
EOF
aapt package -f -M apk/AndroidManifest.xml -S apk/res \
  -I /usr/share/android-framework-res/framework-res.apk -F hello.apk >/dev/null
(cd apk && zip -q -X ../hello.apk lib/x86_64/libhello.so)
cp hello.apk "$out/hello.apk"

# xapk
mkdir xapk
cp hello.apk xapk/base.apk
cat >xapk/manifest.json <<'EOF'
{"xapk_version":2,"package_name":"com.example.hello","name":"Hello Tool",
 "version_name":"1.2.3","min_sdk_version":"24"}
EOF
(cd xapk && zip -q -X -0 "$out/hello.xapk" manifest.json base.apk)

# msix
mkdir -p msix/Assets
cp icon.png msix/Assets/StoreLogo.scale-100.png
cat >msix/AppxManifest.xml <<'EOF'
<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10">
  <Identity Name="Example.HelloTool" Publisher="CN=Nobody" Version="1.2.3.0" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Hello Tool</DisplayName>
    <Logo>Assets\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.22621.0" />
  </Dependencies>
</Package>
EOF
(cd msix && zip -q -X -r "$out/hello.msix" .)

# archives with a Linux program
mkdir -p tool
head -c 64 "$out/hello.AppImage" >tool/hello
printf '\0\0\0\0' | dd of=tool/hello bs=1 seek=8 conv=notrunc status=none
tar --owner=0 --group=0 --mtime=@"$SOURCE_DATE_EPOCH" -czf "$out/hello-linux.tar.gz" tool
zip -q -X "$out/hello-linux.zip" tool/hello

ls -l "$out"
