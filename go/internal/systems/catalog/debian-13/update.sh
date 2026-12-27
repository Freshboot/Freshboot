. ./common.sh
. ./apt.sh
say 1 "Updating every package"
apt-get update
apt_get 2 95 dist-upgrade
apt-get --assume-yes autoremove --purge
no_background
