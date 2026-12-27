# Makes the desktop out of the cloud image that the installer of Ubuntu makes
# with its default choices.
. ./common.sh
. ./apt.sh

say 1 "Getting the list of packages"
stop_apt_jobs
apt-get update

say 2 "Updating the cloud image"
apt_get 2 6 dist-upgrade

say 6 "Installing the desktop"
locale-gen en_US.UTF-8
update-locale LANG=en_US.UTF-8
desktop="ubuntu-desktop-minimal ubuntu-minimal ubuntu-standard linux-generic-hwe-26.04 language-pack-en language-pack-gnome-en"
# shellcheck disable=SC2086 # They are many words.
apt_get 6 60 install $desktop

say 60 "Installing the snaps"
snap wait system seed.loaded
snap refresh --hold
percent=60
# The same ones as on the installation disk.
while read -r name channel; do
  say "$percent" "Installing the snap $name"
  snap install "$name" --channel="$channel"
  percent=$((percent + 2))
done <<'S'
snapd latest/stable
core24 latest/stable
bare latest/stable
gtk-common-themes latest/stable
mesa-2404 latest/stable
gnome-46-2404 latest/stable
firefox latest/stable/ubuntu-26.04
snap-store 2/stable/ubuntu-26.04
snapd-desktop-integration latest/stable/ubuntu-26.04
desktop-security-center 1/stable/ubuntu-26.04
firmware-updater 1/stable/ubuntu-26.04
prompting-client 1/stable/ubuntu-26.04
hwctl latest/stable/ubuntu-26.04
S

say 88 "Setting up the account"
add_user adm cdrom sudo dip plugdev users lpadmin
cat > /etc/gdm3/custom.conf <<G
[daemon]
AutomaticLoginEnable=true
AutomaticLogin=$user
G
open_keyring
echo yes | user_file .config/gnome-initial-setup-done
echo yes | user_file .config/gnome-initial-setup/upgrade-26.04-done
hide_autostart update-notifier
firefox_starts_clean /etc/firefox/defaults/pref/first-run.js

say 90 "Removing what only servers need"
apt-get --assume-yes purge linux-image-virtual vim vim-runtime curl gnome-terminal gnome-terminal-data
# shellcheck disable=SC2086
only_these $desktop grub-efi-amd64 grub-efi-amd64-signed shim-signed initramfs-tools cloud-init snapd
rm -f /etc/netplan/*
printf '# Let NetworkManager manage all devices on this system\nnetwork:\n  version: 2\n  renderer: NetworkManager\n' > /etc/netplan/01-network-manager-all.yaml
chmod 600 /etc/netplan/01-network-manager-all.yaml
systemctl disable systemd-networkd.service systemd-networkd.socket || true
# Asks Ubuntu all the time if there is an internet.
mkdir -p /etc/NetworkManager/conf.d
: > /etc/NetworkManager/conf.d/20-connectivity-ubuntu.conf
touch /etc/cloud/cloud-init.disabled

say 96 "Setting up the start"
swap_file /swap.img
no_background
# The installer only keeps memory for crash reports of the kernel on computers
# with 6 GB or more.
: > /etc/default/grub.d/kdump-tools.cfg
systemctl disable --now kdump-tools.service
grub "quiet splash"
/usr/libexec/freshboot-helper install
