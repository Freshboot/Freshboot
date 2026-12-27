# What the setup scripts of all Linux systems have in common. They run as root,
# with the account in FRESHBOOT_USER and FRESHBOOT_PASSWORD.
set -eu
export LC_ALL=C.UTF-8
user=$FRESHBOOT_USER
home=/home/$user

# say <percent> <what happens now>
say() { echo "::progress $1 $2"; }

# add_user <groups>: the groups the installer of the system gives
add_user() {
  useradd --create-home --shell /bin/bash --comment User "$user"
  echo "$user:$FRESHBOOT_PASSWORD" | chpasswd
  for group in "$@"; do
    if getent group "$group" > /dev/null; then usermod --append --groups "$group" "$user"; fi
  done
}

# as_user <command>: in the desktop of the person who is signed in
as_user() {
  runtime=/run/user/$(id -u "$user")
  runuser -u "$user" -- env HOME="$home" XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" "$@"
}

# user_file <path in the home folder>: writes what comes in
user_file() {
  runuser -u "$user" -- sh -c 'mkdir -p "$(dirname "$1")" && cat > "$1"' - "$home/$1"
}

# hide_autostart <name>: like turning it off in the settings of the desktop
hide_autostart() {
  if [ -e "/etc/xdg/autostart/$1.desktop" ]; then
    printf '[Desktop Entry]\nType=Application\nName=%s\nHidden=true\n' "$1" | user_file ".config/autostart/$1.desktop"
  fi
}

# open_keyring: with automatic sign in there is no password to open the keyring
# with, and the first app that uses it would ask for one. Without a password it
# is always open.
open_keyring() {
  printf '[keyring]\ndisplay-name=Login\nctime=0\nmtime=0\nlock-on-idle=false\nlock-after=false\n' |
    user_file .local/share/keyrings/login.keyring
  printf login | user_file .local/share/keyrings/default
  chmod 700 "$home/.local/share/keyrings"
  chmod 600 "$home/.local/share/keyrings"/*
}

# swap_file <path>: 2 GB that only take space once they are used
swap_file() {
  fallocate -l 2G "$1"
  chmod 600 "$1"
  mkswap "$1" > /dev/null
  echo "$1 none swap sw 0 0" >> /etc/fstab
}

# no_background: nothing updates, cleans or reports by itself. In a machine that
# lives for minutes that would only be in the way. The host sets the time.
no_background() {
  for unit in \
    anacron.service anacron.timer apport-autoreport.path apport-autoreport.timer apt-daily.timer apt-daily-upgrade.timer \
    apt-news.service dpkg-db-backup.timer dnf-makecache.timer dnf5-makecache.timer e2scrub_all.timer esm-cache.service \
    fstrim.timer fwupd-refresh.timer raid-check.timer unbound-anchor.timer logrotate.timer man-db.timer motd-news.timer plocate-updatedb.timer \
    snapd.snap-repair.timer sysstat-collect.timer sysstat-rotate.timer sysstat-summary.timer systemd-timesyncd.service chrony.service chronyd.service \
    ua-timer.timer unattended-upgrades.service update-notifier-download.timer update-notifier-motd.timer \
    serial-getty@ttyS0.service \
    sleep.target suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target
  do
    if systemctl cat "$unit" > /dev/null 2>&1; then
      # This also takes away its other names, which can't be masked.
      systemctl disable --now "$unit" > /dev/null 2>&1 || true
      systemctl mask --now "$unit"
    fi
  done
}

# clean_up: what only the installation needed, and what it wrote down
clean_up() {
  journalctl --rotate --vacuum-time=1s > /dev/null 2>&1 || true
  find /var/log -type f \( -name '*.gz' -o -name '*.1' -o -name '*.old' \) -delete
  find /var/log -type f -not -path '/var/log/journal/*' -exec truncate --size 0 {} +
  rm -rf /var/lib/cloud /run/cloud-init /var/log/installer /var/tmp/* /tmp/* /root/.cache /root/.bash_history /root/.ssh "$home/.bash_history"
  rm -f /var/crash/* /etc/ssh/ssh_host_*
}

# firefox_starts_clean <file>: no welcome pages, only a new tab
firefox_starts_clean() {
  mkdir -p "$(dirname "$1")"
  cat > "$1" <<'P'
pref("browser.aboutwelcome.enabled", false);
pref("browser.preonboarding.enabled", false);
pref("browser.startup.homepage_override.mstone", "ignore");
pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
pref("startup.homepage_welcome_url", "");
pref("startup.homepage_welcome_url.additional", "");
pref("termsofuse.bypassNotification", true);
P
}
