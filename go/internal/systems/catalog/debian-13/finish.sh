. ./common.sh
. ./apt.sh
systemctl is-system-running --wait || true
apt-get --assume-yes autoremove --purge
apt-get clean
clean_up
