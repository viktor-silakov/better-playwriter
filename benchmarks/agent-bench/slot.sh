#!/bin/sh
# usage: CHROME=<Chrome for Testing binary> EXTENSION=<unpacked extension dir> slot.sh <profile-dir>
# Starts a headless Chrome with the extension in its own profile and prints its PID.
mkdir -p "$1"
nohup "$CHROME" --user-data-dir="$1" --headless=new --no-first-run --no-default-browser-check --disable-search-engine-choice-screen --window-size=1366,900 --disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable --disable-extensions-except="$EXTENSION" --load-extension="$EXTENSION" about:blank >"$1.log" 2>&1 &
echo $!
