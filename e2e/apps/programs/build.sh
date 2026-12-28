#!/bin/bash
# Builds the test programs and their installers.
#   e2e/apps/programs/build.sh <folder> [linux]
# Needs Go and dpkg-deb. Those for Windows and Fedora also need, on Debian:
# apt install nsis wixl rpm. With "linux" only what Debian opens is built.
set -euo pipefail
out=$(realpath -m "${1:?needs a folder}")
only=${2:-}
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$out"
export CGO_ENABLED=0 GOARCH=amd64 SOURCE_DATE_EPOCH=1700000000

for does in window no-window ends crash crash-later; do
  GOOS=linux go build -trimpath -ldflags "-s -w -X main.does=$does" -o "$work/$does" .
  # No console window may stand in for the window of the app.
  [ "$only" = linux ] || GOOS=windows go build -trimpath -ldflags "-s -w -H=windowsgui -X main.does=$does" -o "$work/$does.exe" .
done

# package <name> <what the app does> <packages it needs>: the tree of a package.
package() {
  install -D -m 755 "$work/$2" "$work/$1/usr/bin/freshboot-demo"
  mkdir -p "$work/$1/usr/share/applications" "$work/$1/DEBIAN"
  cat >"$work/$1/usr/share/applications/freshboot-demo.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Freshboot Demo
Exec=freshboot-demo
StartupWMClass=Freshboot-demo
EOF
  cat >"$work/$1/DEBIAN/control" <<EOF
Package: freshboot-demo
Version: 1.2.3
Architecture: amd64
Maintainer: Freshboot <mail@freshboot.site>
Depends: $3
Description: Freshboot Demo
EOF
}
deb() {
  package "$@"
  dpkg-deb --root-owner-group --build "$work/$1" "$out/$1.deb" >/dev/null
}
deb demo window libc6
deb demo-missing window "libc6, libfreshboot-nowhere2 (>= 2.0)"
deb demo-no-window no-window libc6
deb demo-ends ends libc6
deb demo-crash crash libc6
deb demo-crash-later crash-later libc6

# One that does everything a list of changes has a section for. It leaves its
# log and the settings of a person when it is removed.
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=Freshboot Demo" \
  -keyout "$work/demo.key" -out "$work/demo.crt" 2>/dev/null
cat >"$work/installed" <<'EOF'
#!/bin/sh
set -e
id freshboot-demo >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin freshboot-demo
mkdir -p /etc/systemd/system/multi-user.target.wants
ln -sf /usr/lib/systemd/system/freshboot-demo.service /etc/systemd/system/multi-user.target.wants/freshboot-demo.service
echo installed >/var/log/freshboot-demo.log
EOF
cat >"$work/removed" <<'EOF'
#!/bin/sh
set -e
rm -f /etc/systemd/system/multi-user.target.wants/freshboot-demo.service
userdel freshboot-demo
EOF
more() {
  local to="$work/$1"
  put() { install -D -m "$1" /dev/stdin "$to/$2"; }
  put 4755 usr/libexec/freshboot-demo-helper <"$work/window"
  put 644 usr/lib/systemd/system/freshboot-demo.service <<EOF
[Unit]
Description=Freshboot Demo Service
[Service]
ExecStart=/usr/bin/freshboot-demo --service
[Install]
WantedBy=multi-user.target
EOF
  put 644 etc/cron.d/freshboot-demo <<<"0 3 * * * root /usr/bin/freshboot-demo --task"
  put 644 etc/profile.d/freshboot-demo.sh <<<'export FRESHBOOT_DEMO=1'
  put 644 etc/xdg/autostart/freshboot-demo.desktop <"$to/usr/share/applications/freshboot-demo.desktop"
  put 644 "$2/freshboot-demo.crt" <"$work/demo.crt"
  echo "MimeType=x-scheme-handler/freshboot-demo;" >>"$to/usr/share/applications/freshboot-demo.desktop"
}
package demo-more window libc6
more demo-more usr/local/share/ca-certificates
install -m 755 "$work/installed" "$work/demo-more/DEBIAN/postinst"
install -m 755 "$work/removed" "$work/demo-more/DEBIAN/postrm"
dpkg-deb --root-owner-group --build "$work/demo-more" "$out/demo-more.deb" >/dev/null
mkdir "$work/demo-portable"
cp "$work/window" "$work/demo-portable/freshboot-demo"
tar -C "$work" --owner=0 --group=0 -czf "$out/demo-portable.tar.gz" demo-portable
[ "$only" != linux ] || exit 0

for does in no-window ends crash crash-later; do cp "$work/$does.exe" "$out/demo-$does.exe"; done
nsis() { makensis -V1 "-DAPP=$work/window.exe" "-DOUT=$out/$1" "${@:2}" setup.nsi; }
nsis demo-setup.exe
nsis demo-fails-setup.exe -DFAILS=42
nsis demo-waits-setup.exe -DWAITS
openssl x509 -in "$work/demo.crt" -outform DER -out "$work/demo.cer"
nsis demo-more-setup.exe "-DMORE=$work/demo.cer"
# An installer that no tool we know has made.
cp "$work/window.exe" "$out/demo-own-setup.exe"
cp fails.wxs "$work"
(cd "$work" && wixl -a x64 -o "$out/demo-fails.msi" fails.wxs)

rm -r "$work/demo/DEBIAN"
cat >"$work/demo.spec" <<EOF
Name: freshboot-demo
Version: 1.2.3
Release: 1
Summary: Freshboot Demo
License: Apache-2.0
AutoReqProv: no
%{?needs:Requires: %{needs}}
%description
Freshboot Demo
%install
cp -a $work/demo/. %{buildroot}/
%files
/usr/bin/freshboot-demo
/usr/share/applications/freshboot-demo.desktop
EOF
rpm() {
  local spec=demo
  [ "$1" != demo-more.rpm ] || spec=demo-more
  rpmbuild -bb --quiet --define "_topdir $work/rpm" --define "_dbpath $work/rpmdb" --define "__os_install_post %{nil}" "${@:2}" "$work/$spec.spec"
  mv "$work"/rpm/RPMS/x86_64/*.rpm "$out/$1"
}
rpm demo.rpm
package demo-more-rpm window none
rm -r "$work/demo-more-rpm/DEBIAN"
more demo-more-rpm etc/pki/ca-trust/source/anchors
cat >"$work/demo-more.spec" <<EOF
Name: freshboot-demo
Version: 1.2.3
Release: 1
Summary: Freshboot Demo
License: Apache-2.0
AutoReqProv: no
%description
Freshboot Demo
%install
cp -a $work/demo-more-rpm/. %{buildroot}/
%post
$(sed 1d "$work/installed")
%postun
$(sed 1d "$work/removed")
%files
$(cd "$work/demo-more-rpm" && find . -type f -printf '/%P\n')
EOF
rpm demo-missing.rpm --define "needs libfreshboot-nowhere.so.2()(64bit)"
rpm demo-more.rpm
ls -l "$out"
