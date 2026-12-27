# For systems with dnf.

# dnf_ <from percent> <to percent> <arguments>
dnf_() {
  from=$1
  to=$2
  shift 2
  rm -f /run/dnf-failed
  # The first half is the download.
  { dnf --assumeyes "$@" 2>&1 || : > /run/dnf-failed; } | awk -v from="$from" -v to="$to" '
    { print; fflush() }
    /^Running transaction/ { half = 50 }
    match($0, /^\[ *[0-9]+\/[0-9]+\]/) {
      split(substr($0, 2, RLENGTH - 2), count, "/")
      percent = int(from + (to - from) * (half + 50 * count[1] / count[2]) / 100)
      if (percent != last) { last = percent; print "::progress " percent; fflush() }
    }'
  [ ! -e /run/dnf-failed ]
}

# only_this_kernel: removes the other ones, once the system runs the one it keeps
only_this_kernel() {
  # shellcheck disable=SC2046 # They are many words.
  old=$(rpm --query --all 'kernel*' --queryformat '%{NAME} %{VERSION}-%{RELEASE}.%{ARCH} %{NEVRA}\n' |
    awk -v keep="$(uname -r)" '$1 ~ /^kernel(-core|-modules|-modules-core|-modules-extra)?$/ && $2 != keep { print $3 }')
  # shellcheck disable=SC2086
  [ -z "$old" ] || dnf --assumeyes remove $old
}
