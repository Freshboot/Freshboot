# For systems with apt.
export DEBIAN_FRONTEND=noninteractive DEBIAN_PRIORITY=critical NEEDRESTART_SUSPEND=1

# apt_get <from percent> <to percent> <arguments>
apt_get() {
  from=$1
  to=$2
  shift 2
  rm -f /run/apt-progress
  mkfifo /run/apt-progress
  while IFS=: read -r kind _ percent _; do
    # The first half is the download.
    case $kind in
      dlstatus) half=0 ;;
      pmstatus) half=50 ;;
      *) continue ;;
    esac
    echo "::progress $((from + (to - from) * (half + ${percent%%.*} / 2) / 100))"
  done < /run/apt-progress &
  # Nobody needs half a system after a crash, so it does not wait for the disk.
  apt-get --assume-yes -o DPkg::Lock::Timeout=600 -o Dpkg::Use-Pty=0 -o Dpkg::Options::=--force-unsafe-io \
    -o APT::Status-Fd=3 "$@" 3> /run/apt-progress
  wait $!
}

# stop_apt_jobs: the cloud image starts to update itself
stop_apt_jobs() {
  systemctl stop apt-daily.timer apt-daily-upgrade.timer apt-daily.service apt-daily-upgrade.service unattended-upgrades.service || true
}

# only_these <packages>: removes what neither these nor the basic system need.
# Before it, purge what they could also have another package for.
only_these() {
  # shellcheck disable=SC2046 # They are many words.
  apt-mark auto $(apt-mark showmanual) > /dev/null
  # shellcheck disable=SC2046
  apt-mark manual "$@" $(dpkg-query -W -f '${db:Status-Abbrev} ${Package} ${Priority}\n' |
    awk '$1 == "ii" && ($3 == "required" || $3 == "important") { print $2 }') > /dev/null
  # What was only suggested goes too.
  apt-get --assume-yes -o APT::AutoRemove::SuggestsImportant=false autoremove --purge
  # Settings of what was removed before.
  # shellcheck disable=SC2046
  apt-get --assume-yes purge $(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' | awk '$1 == "rc" { print $2 }')
}

# only_this_kernel: removes the other ones, once the system runs the one it keeps
only_this_kernel() {
  version=$(uname -r)
  # shellcheck disable=SC2046
  apt-get --assume-yes purge $(dpkg-query -W -f '${db:Status-Abbrev} ${Package}\n' |
    awk -v keep="${version%-*}" '$1 == "ii" && $2 ~ /^linux-.*-[0-9]+\.[0-9]+\.[0-9]+/ && !index($2, keep) { print $2 }')
}

# grub: starts at once, without the picture of plymouth. When that ends late, it
# takes the screen away from the desktop, and GDM shows a second sign in there.
grub() {
  rm -f /etc/default/grub.d/*cloud*
  cat > /etc/default/grub <<G
GRUB_DEFAULT=0
GRUB_TIMEOUT_STYLE=hidden
GRUB_TIMEOUT=0
GRUB_DISTRIBUTOR=\`( . /etc/os-release && echo \${NAME} )\`
GRUB_CMDLINE_LINUX_DEFAULT="quiet systemd.show_status=false"
GRUB_CMDLINE_LINUX=""
G
  update-grub
}
