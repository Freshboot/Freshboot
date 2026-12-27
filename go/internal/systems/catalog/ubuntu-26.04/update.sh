. ./common.sh
. ./apt.sh
say 1 "Updating every package"
apt-get update
apt_get 2 70 dist-upgrade
apt-get --assume-yes autoremove --purge
say 70 "Updating the snaps"
snap refresh
no_background
