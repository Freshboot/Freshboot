. ./common.sh
. ./dnf.sh
systemctl is-system-running --wait || true
# The one that signing in may have started would answer instead of ours.
pkill -u "$user" -x ksecretd || true
as_user python3 wallet.py
only_this_kernel
dnf --assumeyes autoremove
dnf clean all
clean_up
