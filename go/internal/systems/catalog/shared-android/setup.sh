# Runs as root in a phone that started for the first time. It has no network, so
# nothing signs up anywhere before it is copied.
set -e

put() { cmd settings put "$1" "$2" "$3"; }

echo "::progress 5 Skipping the first questions"
put global device_provisioned 1
put secure user_setup_complete 1
put secure immersive_mode_confirmations confirmed
put global package_verifier_user_consent -1
put global verifier_verify_adb_installs 0
# Chrome starts with its first page and not with questions.
for place in /data/local /data/local/tmp; do
  echo "chrome --disable-fre --no-default-browser-check --no-first-run" > "$place/chrome-command-line"
  chmod 644 "$place/chrome-command-line"
done

echo "::progress 10 Setting up the screen"
cmd lock_settings set-disabled true
put system screen_off_timeout 2147483647
put global stay_on_while_plugged_in 15
put system accelerometer_rotation 1
put secure show_ime_with_hard_keyboard 1

# The rules of Freshboot decide about the network, and they may allow nothing.
# Android only says that there is none when the check of Google fails.
echo "::progress 15 Setting up the network"
put global captive_portal_mode 0
put global private_dns_mode off
put global wifi_scan_always_enabled 0
put global ble_scan_always_enabled 0
cmd wifi set-wifi-enabled enabled
cmd phone data disable || true
# The emulator has no such radios. Bluetooth would crash again and again, and
# Android writes a bug report about the other one.
put global bluetooth_on 0
cmd bluetooth_manager disable || true
cmd uwb disable-uwb || true

# Android keeps apps asleep that nobody opened yet. The home screen of a tablet
# has a clock and a calendar, and they would stay grey.
for app in com.google.android.deskclock com.google.android.calendar; do
  cmd package unstop "$app" || true
done

echo "::progress 20 Compiling the apps"
cmd package compile -m speed-profile -a | grep -v Success || true
echo "::progress 95 Cleaning up"
cmd package trim-caches 100G || true
sync
