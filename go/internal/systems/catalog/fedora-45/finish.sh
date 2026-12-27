. ./common.sh
. ./dnf.sh
systemctl is-system-running --wait || true
# The one that signing in may have started would answer instead of ours.
pkill -u "$user" -x ksecretd || true
as_user python3 wallet.py
# The checks need it again. From the next start on, signing in starts it.
as_user busctl --user call org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus StartServiceByName su org.kde.secretservicecompat 0
only_this_kernel
dnf --assumeyes autoremove
dnf clean all
clean_up
