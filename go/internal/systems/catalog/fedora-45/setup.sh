# Makes the KDE edition of Fedora out of the cloud image of Fedora.
. ./common.sh
. ./dnf.sh

# The edition says what runs, so it comes first.
say 1 "Getting the list of packages"
dnf_ 1 3 install --allowerasing fedora-release-identity-kde-desktop fedora-release-kde-desktop

say 3 "Updating the cloud image"
dnf_ 3 10 upgrade

# The group of the KDE edition, without the apps it has that the edition's own
# disk does not, and with what that disk has on top of the group. That disk has
# no H.264 codec, so the repository of Cisco stays out.
say 10 "Installing the desktop"
dnf_ 10 90 --disablerepo=fedora-cisco-openh264 install --exclude=krusader,ktorrent,digikam,k3b \
  @kde-desktop-environment kernel kernel-modules-extra plasma-welcome-fedora kxkb2locale1 \
  libreoffice-draw libreoffice-math mediawriter zenity less-color redhat-systemd-presets-desktop \
  udisks2-btrfs udisks2-lvm2 glibc-all-langpacks langpacks-en fedora-flathub-remote

say 90 "Setting up the account"
add_user wheel
mkdir -p /etc/plasmalogin.conf.d
printf '[Autologin]\nUser=%s\nSession=plasma\n' "$user" > /etc/plasmalogin.conf.d/50-sign-in.conf
# The questions about language and account that a new install starts with.
touch /etc/plasma-setup-done
printf '[General]\nLastSeenVersion=%s\n' "$(rpm --query --queryformat '%{VERSION}' plasma-welcome)" |
  user_file .config/plasma-welcomerc
printf '[Daemon]\nAutolock=false\nLockOnResume=false\nTimeout=0\n' | user_file .config/kscreenlockerrc
printf '[AC][Display]\nDimDisplayWhenIdle=false\nTurnOffDisplayWhenIdle=false\n\n[AC][SuspendAndShutdown]\nAutoSuspendAction=0\n' |
  user_file .config/powerdevilrc
# A real sign in with a password makes the wallet of this name.
printf '[Wallet]\nDefault Wallet=kdewallet\nFirst Use=false\n' | user_file .config/kwalletrc
# Looks for updates and says so.
hide_autostart org.kde.discover.notifier
firefox_starts_clean /usr/lib64/firefox/defaults/pref/first-run.js

say 92 "Removing what only servers need"
dnf --assumeyes remove cloud-init cloud-utils-growpart console-login-helper-messages dhcpcd \
  'qemu-user-static*' netcat fedora-release-cloud
rm -rf /etc/cloud /etc/NetworkManager/system-connections/* \
  /etc/ssh/sshd_config.d/50-cloud-init.conf
# As the installer of the edition leaves them, for what the cloud image had on.
systemctl preset-all
systemctl --global preset-all
systemctl set-default graphical.target

say 96 "Setting up the start"
no_background
# A virtual machine has no machine checks to write down, and on an AMD
# processor this service only fails.
systemctl mask mcelog.service
grubby --update-kernel=ALL --remove-args="console=ttyS0,115200n8 console=tty1 no_timer_check systemd.firstboot=off" \
  --args="rhgb quiet"
sed -i '/^GRUB_CMDLINE_LINUX/d; /^GRUB_TIMEOUT/d; /^GRUB_TERMINAL/d; /^GRUB_SERIAL/d' /etc/default/grub
printf 'GRUB_TIMEOUT=0\nGRUB_TIMEOUT_STYLE=hidden\nGRUB_CMDLINE_LINUX="rhgb quiet"\n' >> /etc/default/grub
grub2-mkconfig --output /boot/grub2/grub.cfg
/usr/libexec/freshboot-helper install
