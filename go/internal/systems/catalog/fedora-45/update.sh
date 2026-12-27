. ./common.sh
. ./dnf.sh
say 1 "Updating every package"
dnf_ 2 95 --disablerepo=fedora-cisco-openh264 upgrade --refresh
no_background
