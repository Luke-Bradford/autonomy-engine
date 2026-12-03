// Menu-bar applet for the studio background service (#1080), run by osascript
// (JavaScript for Automation) so it needs no Swift or Electron toolchain.
//
// It is a WINDOW onto the one launchd service: every fact and action comes from
// `node scripts/service.mjs info|start|stop|restart`. It holds no address, no
// launchd label and no server of its own, so it cannot become a second way to
// run studio. It touches no credentials.
/* global ObjC, $ */
ObjC.import('Cocoa');

const env = $.NSProcessInfo.processInfo.environment;
const nodeBin = ObjC.unwrap(env.objectForKey('STUDIO_NODE_BIN'));
const serviceScript = ObjC.unwrap(env.objectForKey('STUDIO_SERVICE_SCRIPT'));

function runService(verb) {
  const task = $.NSTask.alloc.init;
  task.executableURL = $.NSURL.fileURLWithPath(nodeBin);
  task.arguments = [serviceScript, verb];
  const out = $.NSPipe.pipe;
  task.standardOutput = out;
  task.standardError = $.NSFileHandle.fileHandleWithNullDevice;
  if (!task.launchAndReturnError(null)) return null;
  const data = out.fileHandleForReading.readDataToEndOfFile;
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions
  task.waitUntilExit;
  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));
}

let info = null;

function refresh() {
  try {
    info = JSON.parse(runService('info'));
  } catch {
    info = null;
  }
}

const item = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);

function entry(menu, title, action, enabled) {
  const i = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, enabled ? action : '', '');
  i.target = delegate;
  menu.addItem(i);
}

function label(menu, text) {
  const i = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(text, '', '');
  i.enabled = false;
  menu.addItem(i);
}

function render() {
  const running = info !== null && info.state === 'running';
  // The icon IS the state: filled when running, hollow when stopped.
  item.button.title = running ? '●' : '○';
  const menu = $.NSMenu.alloc.init;
  menu.autoenablesItems = false;
  const build = info ? [info.commit, info.branch].filter(Boolean).join(' on ') : '';
  const head = running ? 'Studio is running' : 'Studio is stopped';
  label(menu, build ? head + ' — ' + build : head);
  if (info) entry(menu, info.url, 'openStudio', true);
  menu.addItem($.NSMenuItem.separatorItem);
  entry(menu, 'Open studio', 'openStudio', running);
  entry(menu, 'Start', 'startService', !running);
  entry(menu, 'Stop', 'stopService', running);
  entry(menu, 'Restart', 'restartService', true);
  menu.addItem($.NSMenuItem.separatorItem);
  entry(menu, 'Reveal logs', 'revealLogs', info !== null);
  entry(menu, 'Quit', 'quitApplet', true);
  item.menu = menu;
}

function tick() {
  refresh();
  render();
}

ObjC.registerSubclass({
  name: 'StudioAppletDelegate',
  methods: {
    openStudio: {
      types: ['void', ['id']],
      implementation: () => {
        if (info) $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString(info.url));
      },
    },
    startService: {
      types: ['void', ['id']],
      implementation: () => {
        runService('start');
        tick();
      },
    },
    stopService: {
      types: ['void', ['id']],
      implementation: () => {
        runService('stop');
        tick();
      },
    },
    restartService: {
      types: ['void', ['id']],
      implementation: () => {
        runService('restart');
        tick();
      },
    },
    revealLogs: {
      types: ['void', ['id']],
      implementation: () => {
        if (info) $.NSWorkspace.sharedWorkspace.openURL($.NSURL.fileURLWithPath(info.logsDir));
      },
    },
    // Quitting the applet leaves the service running: it never owned it.
    quitApplet: {
      types: ['void', ['id']],
      implementation: () => {
        $.NSApplication.sharedApplication.terminate(null);
      },
    },
    poll: {
      types: ['void', ['id']],
      implementation: () => {
        tick();
      },
    },
  },
});
const delegate = $.StudioAppletDelegate.alloc.init;

$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyAccessory);
tick();
$.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
  5,
  delegate,
  'poll',
  null,
  true,
);
// JXA calls a no-argument Objective-C method by reading it as a property.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions
$.NSApplication.sharedApplication.run;
