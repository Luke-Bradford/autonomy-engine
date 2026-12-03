#!/bin/bash
# Build the studio menu-bar applet (#1080) into ~/Applications/Studio Applet.app.
# Needs only `swiftc` (Xcode Command Line Tools). Run, then open the app; add it
# to Login Items to keep it resident.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app="${APPLET_OUT:-$HOME/Applications}/Studio Applet.app"
node_bin="$(command -v node)"
mkdir -p "$app/Contents/MacOS"
swiftc -O -o "$app/Contents/MacOS/StudioApplet" "$here/StudioApplet.swift"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Studio Applet</string>
  <key>CFBundleIdentifier</key><string>com.autonomy.studio-applet</string>
  <key>CFBundleExecutable</key><string>StudioApplet</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
  <key>StudioNodeBin</key><string>$node_bin</string>
  <key>StudioServiceScript</key><string>$here/../scripts/service.mjs</string>
</dict></plist>
PLIST
echo "built $app"
