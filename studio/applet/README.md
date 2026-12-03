# Studio menu-bar applet

Shows whether the studio background service is running, which build it serves
(short SHA and branch) and its address, and lets you open, start, stop, restart
it or reveal its logs. `bash applet/build.sh` (from `studio/`) builds `~/Applications/Studio Applet.app`
(no compiler needed, it is a launcher around `osascript`); open it, and add it to Login
Items to keep it resident.

It is a window onto the ONE launchd service: every fact and action goes through
`scripts/service.mjs info|start|stop|restart`, which runs `launchctl` against the
installed agent. The applet holds no port and starts no server, and Quit leaves
the service running. The address lives only in `scripts/service-control.mjs`.
