// Menu-bar applet for the studio background service (#1080).
//
// It is a WINDOW onto the one launchd service, nothing more: every fact and every
// action comes from `node scripts/service.mjs info|start|stop|restart`. It holds
// no address, no launchd label and no server of its own, so it cannot become a
// second way to run studio. It touches no credentials.
import Cocoa

// Written into Info.plist by build.sh, so the .app can find the script it wraps.
let bundle = Bundle.main
let nodeBin = bundle.object(forInfoDictionaryKey: "StudioNodeBin") as? String ?? "/usr/bin/env"
let serviceScript = bundle.object(forInfoDictionaryKey: "StudioServiceScript") as? String ?? ""

struct Info: Decodable {
    let state: String
    let commit: String?
    let branch: String?
    let url: String
    let logsDir: String
}

func runService(_ args: [String]) -> Data? {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: nodeBin)
    p.arguments = (nodeBin == "/usr/bin/env" ? ["node"] : []) + [serviceScript] + args
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return nil }
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return data
}

final class Applet: NSObject, NSApplicationDelegate {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    var info: Info?
    var timer: Timer?

    func applicationDidFinishLaunching(_ n: Notification) {
        refresh()
        timer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in self?.refresh() }
    }

    func refresh() {
        DispatchQueue.global().async {
            let data = runService(["info"])
            let parsed = data.flatMap { try? JSONDecoder().decode(Info.self, from: $0) }
            DispatchQueue.main.async { self.info = parsed; self.render() }
        }
    }

    func render() {
        let running = info?.state == "running"
        // The icon IS the state: filled when running, hollow when stopped.
        item.button?.title = running ? "●" : "○"
        let menu = NSMenu()
        let build = [info?.commit, info?.branch].compactMap { $0 }.joined(separator: " on ")
        let head = running ? "Studio is running" : "Studio is stopped"
        menu.addItem(label(build.isEmpty ? head : "\(head) — \(build)"))
        if let url = info?.url { menu.addItem(withTitle: url, action: #selector(open), keyEquivalent: "").target = self }
        menu.addItem(.separator())
        add(menu, "Open studio", #selector(open), enabled: running)
        add(menu, "Start", #selector(start), enabled: !running)
        add(menu, "Stop", #selector(stop), enabled: running)
        add(menu, "Restart", #selector(restart), enabled: true)
        menu.addItem(.separator())
        add(menu, "Reveal logs", #selector(logs), enabled: info != nil)
        add(menu, "Quit", #selector(quit), enabled: true)
        item.menu = menu
    }

    func label(_ s: String) -> NSMenuItem {
        let i = NSMenuItem(title: s, action: nil, keyEquivalent: "")
        i.isEnabled = false
        return i
    }

    func add(_ m: NSMenu, _ title: String, _ sel: Selector, enabled: Bool) {
        let i = NSMenuItem(title: title, action: enabled ? sel : nil, keyEquivalent: "")
        i.target = self
        m.addItem(i)
    }

    func act(_ verb: String) {
        DispatchQueue.global().async { _ = runService([verb]); self.refresh() }
    }

    @objc func open() { if let u = info.flatMap({ URL(string: $0.url) }) { NSWorkspace.shared.open(u) } }
    @objc func start() { act("start") }
    @objc func stop() { act("stop") }
    @objc func restart() { act("restart") }
    @objc func logs() { if let d = info?.logsDir { NSWorkspace.shared.open(URL(fileURLWithPath: d)) } }
    // Quitting the applet leaves the service running: it never owned it.
    @objc func quit() { NSApp.terminate(nil) }
}

let app = NSApplication.shared
let delegate = Applet()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
