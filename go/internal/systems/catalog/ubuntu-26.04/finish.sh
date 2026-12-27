. ./common.sh
. ./apt.sh
systemctl is-system-running --wait || true
as_user gsettings set org.gnome.desktop.session idle-delay 0
as_user gsettings set org.gnome.desktop.screensaver lock-enabled false
as_user gsettings set org.gnome.settings-daemon.plugins.power sleep-inactive-ac-type nothing
as_user gsettings set org.gnome.settings-daemon.plugins.power idle-dim false
# The kernel of the cloud image was still running before the restart.
only_this_kernel
apt-get --assume-yes autoremove --purge
apt-get clean
# Old versions of snaps.
snap list --all | awk '/disabled/ { print $1, $3 }' | while read -r name revision; do
  snap remove "$name" --revision="$revision"
done
clean_up
