# Makes the desktop out of the cloud image that the installer of Debian makes
# when somebody picks Xfce.
. ./common.sh
. ./apt.sh

say 1 "Getting the list of packages"
stop_apt_jobs
rm -rf /etc/apt/sources.list.d/* /etc/apt/mirrors
cat > /etc/apt/sources.list <<'S'
deb http://deb.debian.org/debian/ trixie main non-free-firmware
deb http://security.debian.org/debian-security trixie-security main non-free-firmware
deb http://deb.debian.org/debian/ trixie-updates main non-free-firmware
S
apt-get update

say 3 "Updating the cloud image"
apt_get 3 8 dist-upgrade

say 8 "Installing the desktop"
sed -i 's/^# *\(en_US.UTF-8 UTF-8\)/\1/' /etc/locale.gen
apt_get 8 10 install locales tasksel
locale-gen
update-locale LANG=en_US.UTF-8
standard=$(tasksel --task-packages standard)
desktop="task-desktop task-xfce-desktop task-english"
# shellcheck disable=SC2086 # They are many words.
apt_get 10 90 install $desktop $standard console-setup keyboard-configuration

say 90 "Setting up the account"
add_user cdrom floppy sudo audio dip video plugdev users netdev scanner bluetooth lpadmin
mkdir -p /etc/lightdm/lightdm.conf.d
printf '[Seat:*]\nautologin-user=%s\n' "$user" > /etc/lightdm/lightdm.conf.d/50-sign-in.conf
open_keyring
hide_autostart light-locker
hide_autostart xfce4-screensaver
user_file .config/xfce4/xfconf/xfce-perchannel-xml/xfce4-power-manager.xml <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-power-manager" version="1.0">
  <property name="xfce4-power-manager" type="empty">
    <property name="blank-on-ac" type="int" value="0"/>
    <property name="dpms-enabled" type="bool" value="false"/>
    <property name="inactivity-on-ac" type="uint" value="14"/>
    <property name="lock-screen-suspend-hibernate" type="bool" value="false"/>
  </property>
</channel>
X
# A new size of the browser window is not a new screen.
user_file .config/xfce4/xfconf/xfce-perchannel-xml/displays.xml <<'X'
<?xml version="1.0" encoding="UTF-8"?>
<channel name="displays" version="1.0">
  <property name="Notify" type="int" value="0"/>
</channel>
X
mkdir -p /etc/X11/xorg.conf.d
printf 'Section "ServerFlags"\n  Option "BlankTime" "0"\nEndSection\n' > /etc/X11/xorg.conf.d/10-stay-on.conf
# The window manager remembers the name the computer had when it started, and
# each copy gets a new one. So it takes every program for one from another
# computer and adds "(on FB-7K2Q)" to its title. This is that text without it.
apt_get 90 91 install gettext
msgfmt --output-file /usr/share/locale/en_US/LC_MESSAGES/xfwm4.mo - <<'P'
msgid ""
msgstr "Content-Type: text/plain; charset=UTF-8\n"

msgid "%s (on %s)"
msgstr "%s"
P
# The clock in the panel only looks at the time once a minute, so a copy would
# show the time of the save at first. Another time zone makes it look.
clock=$(sed -n 's/.*name="\(plugin-[0-9]*\)" type="string" value="clock".*/\1/p' /etc/xdg/xfce4/panel/default.xml)
mkdir -p /etc/systemd/user
cat > /etc/systemd/user/panel-clock.service <<S
[Unit]
Description=Show the new time in the panel
[Service]
Type=oneshot
ExecStart=xfconf-query -c xfce4-panel -p /plugins/$clock/timezone -n -t string -s UTC
ExecStart=xfconf-query -c xfce4-panel -p /plugins/$clock/timezone -r
S
cat > /etc/systemd/user/panel-clock.timer <<'S'
[Unit]
Description=Show the new time in the panel
[Timer]
OnClockChange=yes
OnTimezoneChange=yes
[Install]
WantedBy=timers.target
S
systemctl --global enable panel-clock.timer
firefox_starts_clean /etc/firefox/defaults/pref/first-run.js

say 92 "Removing what only servers need"
apt-get --assume-yes purge vim vim-runtime
# shellcheck disable=SC2086
only_these $desktop $standard tasksel locales console-setup keyboard-configuration sudo \
  linux-image-amd64 grub-efi-amd64 grub-efi-amd64-signed shim-signed initramfs-tools
# The desktop has NetworkManager.
rm -rf /etc/netplan /etc/systemd/network/* /etc/cloud
printf 'source /etc/network/interfaces.d/*\n\nauto lo\niface lo inet loopback\n' > /etc/network/interfaces
systemctl disable systemd-networkd.service systemd-networkd.socket || true
rm -f /etc/resolv.conf

say 97 "Setting up the start"
swap_file /swapfile
no_background
grub quiet
/usr/libexec/freshboot-helper install
