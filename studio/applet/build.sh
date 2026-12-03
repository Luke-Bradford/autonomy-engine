#!/bin/bash
# Build the studio menu-bar applet (#1080) into ~/Applications/Studio Applet.app.
# No compiler needed: the app is a launcher that runs studio-applet.js under
# osascript. Run, then open the app; add it to Login Items to keep it resident.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
app="${APPLET_OUT:-$HOME/Applications}/Studio Applet.app"
node_bin="$(command -v node)"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$here/studio-applet.js" "$app/Contents/Resources/studio-applet.js"
cat > "$app/Contents/MacOS/StudioApplet" <<LAUNCHER
#!/bin/bash
export STUDIO_NODE_BIN='$node_bin'
export STUDIO_SERVICE_SCRIPT='$here/../scripts/service.mjs'
exec /usr/bin/osascript -l JavaScript "\$(dirname "\$0")/../Resources/studio-applet.js"
LAUNCHER
chmod +x "$app/Contents/MacOS/StudioApplet"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Studio Applet</string>
  <key>CFBundleIdentifier</key><string>com.autonomy.studio-applet</string>
  <key>CFBundleExecutable</key><string>StudioApplet</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
echo "built $app"
