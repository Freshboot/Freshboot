. ./common.sh
. ./apt.sh
systemctl is-system-running --wait || true
only_this_kernel
apt-get --assume-yes autoremove --purge
apt-get clean
clean_up
