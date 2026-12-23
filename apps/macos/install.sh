#!/usr/bin/env bash
# Builds Rachel.app and installs it. No Apple Developer account is needed.
#
#   ./install.sh               build and install to /Applications
#   ./install.sh --autostart   also open Rachel at login
#   ./install.sh --no-autostart   stop opening Rachel at login
#
# RACHEL_SIGN_IDENTITY: optional certificate name from your keychain. The default is an ad-hoc
# signature, which is free but looks like a new app to macOS after every rebuild.
set -euo pipefail

APP_NAME="Rachel"
BUNDLE_ID="io.rachel.macos"
EXECUTABLE="RachelMac"
DESTINATION="/Applications/${APP_NAME}.app"
AGENT="${HOME}/Library/LaunchAgents/${BUNDLE_ID}.plist"
SIGN_IDENTITY="${RACHEL_SIGN_IDENTITY:--}"

fail() {
  echo "error: $*" >&2
  exit 1
}

autostart=""
for argument in "$@"; do
  case "$argument" in
    --autostart) autostart="on" ;;
    --no-autostart) autostart="off" ;;
    -h | --help)
      sed -n '2,9s/^# \{0,1\}//p' "$0"
      exit 0
      ;;
    *) fail "unknown option: $argument" ;;
  esac
done

[ "$(uname -s)" = "Darwin" ] || fail "this script must run on macOS"
[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 15 ] || fail "macOS 15 or later is required"
command -v swift >/dev/null || fail "Swift is missing. Run: xcode-select --install"

cd "$(dirname "$0")"

echo "Building ${APP_NAME}..."
swift build -c release --product "$EXECUTABLE"
products="$(swift build -c release --product "$EXECUTABLE" --show-bin-path)"
binary="${products}/${EXECUTABLE}"
brand="${products}/Rachel_RachelBrand.bundle"
[ -x "$binary" ] || fail "the build did not produce ${EXECUTABLE}"
[ -d "$brand" ] || fail "the build did not produce the logo and fonts"

# Assemble and sign beside nothing else, so a failure never leaves a half-installed app.
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
bundle="${staging}/${APP_NAME}.app"
mkdir -p "${bundle}/Contents/MacOS" "${bundle}/Contents/Resources"
cp "$binary" "${bundle}/Contents/MacOS/${EXECUTABLE}"
cp Resources/Info.plist "${bundle}/Contents/Info.plist"
plutil -lint -s "${bundle}/Contents/Info.plist"
cp -R "$brand" "${bundle}/Contents/Resources/"
swift Resources/make-icon.swift "${brand}/Assets/logo.svg" "${staging}/AppIcon.iconset"
iconutil -c icns -o "${bundle}/Contents/Resources/AppIcon.icns" "${staging}/AppIcon.iconset"
codesign --force --deep --sign "$SIGN_IDENTITY" --identifier "$BUNDLE_ID" "$bundle"
codesign --verify --strict "$bundle"

if pgrep -x "$EXECUTABLE" >/dev/null; then
  echo "Closing the running app..."
  osascript -e "tell application id \"${BUNDLE_ID}\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 50); do
    pgrep -x "$EXECUTABLE" >/dev/null || break
    sleep 0.1
  done
  pkill -x "$EXECUTABLE" || true
fi

rm -rf "$DESTINATION"
ditto "$bundle" "$DESTINATION"
echo "Installed ${DESTINATION}"

stop_agent() {
  launchctl bootout "gui/$(id -u)/${BUNDLE_ID}" >/dev/null 2>&1 || true
}

if [ "$autostart" = "on" ]; then
  mkdir -p "$(dirname "$AGENT")"
  cat >"$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${BUNDLE_ID}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-a</string>
    <string>${DESTINATION}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
PLIST
  stop_agent
  launchctl bootstrap "gui/$(id -u)" "$AGENT"
  echo "Rachel will open at login"
elif [ "$autostart" = "off" ]; then
  stop_agent
  rm -f "$AGENT"
  echo "Rachel will no longer open at login"
fi

open "$DESTINATION"
