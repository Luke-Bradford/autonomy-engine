/**
 * The two launchd agents of a packaged install: the SERVICE (the studio server)
 * and the UPDATER (the only thing that may replace `app/`).
 *
 * Rendered, not templated with `sed`: a path in a macOS home directory can hold
 * `&` or a space, and a substitution that does not escape it writes a plist
 * launchd refuses at bootstrap — a failure that surfaces during first install,
 * when there is the least to debug it with.
 */

export const SERVICE_LABEL = 'com.autonomy.studio';
export const UPDATER_LABEL = 'com.autonomy.studio-updater';

/**
 * What `state/update-request.json` holds before any request has been made.
 * launchd's `WatchPaths` needs the path to exist, and `null` is a request the
 * updater reads as "nothing asked" and the server reads as "no request".
 */
export const SEED_REQUEST = 'null\n';

function esc(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function dict(entries) {
  return entries
    .map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`)
    .join('\n');
}

function args(list) {
  return list.map((a) => `    <string>${esc(a)}</string>`).join('\n');
}

function plist(body) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
</dict>
</plist>
`;
}

/** @param {{ layout: import('../../packages/server/src/update/layout.js').InstallLayout, port: number }} opts */
export function renderServicePlist({ layout, port }) {
  const state = layout.state;
  const logs = `${layout.home}/logs`;
  return plist(`  <key>Label</key>
  <string>${esc(SERVICE_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${args([`${layout.app}/node`, `${layout.app}/dist/index.js`])}
  </array>
  <key>WorkingDirectory</key>
  <string>${esc(layout.app)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${dict([
  ['STUDIO_HOME', layout.home],
  ['NODE_ENV', 'production'],
  ['HOST', '127.0.0.1'],
  ['PORT', String(port)],
  ['DB_PATH', `${state}/app.sqlite`],
  ['AUTONOMY_DATA_DIR', state],
  ['WORKSPACE_GIT_ROOT', `${state}/git`],
  ['WEB_ROOT', `${layout.app}/web`],
])}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${esc(logs)}/service.out.log</string>
  <key>StandardErrorPath</key>
  <string>${esc(logs)}/service.err.log</string>`);
}

/** @param {{ layout: import('../../packages/server/src/update/layout.js').InstallLayout, port: number }} opts */
export function renderUpdaterPlist({ layout, port }) {
  const dir = `${layout.home}/updater`;
  const logs = `${layout.home}/logs`;
  return plist(`  <key>Label</key>
  <string>${esc(UPDATER_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
${args([`${dir}/node`, `${dir}/updater.mjs`])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${dict([
  ['STUDIO_HOME', layout.home],
  ['STUDIO_PORT', String(port)],
  ['STUDIO_SERVICE_LABEL', SERVICE_LABEL],
])}
  </dict>
  <key>WatchPaths</key>
  <array>
${args([layout.requestPath])}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${esc(logs)}/updater.out.log</string>
  <key>StandardErrorPath</key>
  <string>${esc(logs)}/updater.err.log</string>`);
}
