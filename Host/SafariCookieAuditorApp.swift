import AppKit
import SafariServices

@main
enum SafariCookieAuditorApp {
    @MainActor static func main() {
        let application = NSApplication.shared
        let delegate = HostDelegate()
        application.delegate = delegate
        application.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { application.run() }
    }
}

@MainActor
final class HostDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private var workflow = HostWorkflow()
    private var window: NSWindow!
    private var source = HistoryReader.standardLocations[0]
    private let profile = NSTextField(string: "")
    private let sourceLabel = NSTextField(wrappingLabelWithString: "")
    private let status = NSTextField(wrappingLabelWithString: "Enable the extension, then copy its profile key here.")
    private var buttons: [NSButton] = []
    private let sourcePreferences = HistorySourcePreferences(defaults: .standard)

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        if let choice = sourcePreferences.load() {
            source = choice.source; profile.stringValue = choice.profileID
            status.stringValue = "Previously confirmed source and profile restored. Verify them before refreshing."
        }
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 720, height: 680),
                          styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.delegate = self; profile.delegate = self
        window.title = "Safari Cookie Auditor"
        let stack = NSStackView()
        stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        let content = window.contentView!
        content.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 26),
            stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -26),
            stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 26)
        ])
        let title = label("Safari Cookie Auditor"); title.font = .systemFont(ofSize: 28, weight: .bold)
        stack.addArrangedSubview(title)
        stack.addArrangedSubview(label("Prepare a local history summary for a review in Safari."))
        stack.addArrangedSubview(label("1. Enable the Safari extension and allow access to all websites. Open its review page and copy the profile key."))
        stack.addArrangedSubview(button("Open Safari Extension Settings", #selector(extensionSettings)))
        stack.addArrangedSubview(label("2. Select this profile’s history database. If access fails, grant Full Disk Access to Safari Cookie Auditor in System Settings → Privacy & Security, then quit and reopen this app."))
        let choices = NSStackView(views: [button("Standard history", #selector(standardSource)),
                                       button("Container history", #selector(containerSource)),
                                       button("Choose history folder…", #selector(chooseFolder))])
        choices.spacing = 10; stack.addArrangedSubview(choices)
        sourceLabel.stringValue = source.path; sourceLabel.isSelectable = true
        sourceLabel.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        sourceLabel.widthAnchor.constraint(equalToConstant: 668).isActive = true
        stack.addArrangedSubview(sourceLabel)
        stack.addArrangedSubview(label("For additional profiles, choose the folder containing that profile’s History.db. A filesystem path does not identify the profile automatically."))
        profile.placeholderString = "Profile key shown by the extension"
        profile.widthAnchor.constraint(equalToConstant: 668).isActive = true
        stack.addArrangedSubview(profile)
        stack.addArrangedSubview(label("3. Publish a fresh summary, return to Safari, and click Scan. Verify trusted domains before selecting cookies."))
        let actions = NSStackView(views: [button("Read History & Publish Summary", #selector(publish)),
                                       button("Forget Summary", #selector(forget))])
        actions.spacing = 10; stack.addArrangedSubview(actions)
        status.widthAnchor.constraint(equalToConstant: 668).isActive = true
        status.isSelectable = true; stack.addArrangedSubview(status)
        let note = label("History counts estimate site usage. They do not prove which cookies are used or whether a login matters. Only domain totals and dates are shared; cookie values are never sent to this app.")
        note.font = .systemFont(ofSize: 12); note.textColor = .secondaryLabelColor
        stack.addArrangedSubview(note)
        window.center(); window.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if !workflow.allows(.close) && workflow.state != .closed {
            status.stringValue = "Wait for the current history operation to finish before quitting."
            return .terminateCancel
        }
        workflow.begin(.close); return .terminateNow
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard workflow.allows(.close) else { status.stringValue = "Wait for the current history operation to finish before closing."; return false }
        return true
    }
    func controlTextDidChange(_ notification: Notification) { workflow.begin(.edit) }
    private func renderControls() {
        buttons.forEach { $0.isEnabled = !workflow.busy && workflow.state != .closed }
        profile.isEnabled = workflow.allows(.edit)
    }
    private func label(_ text: String) -> NSTextField {
        let field = NSTextField(wrappingLabelWithString: text)
        field.widthAnchor.constraint(equalToConstant: 668).isActive = true
        return field
    }
    private func button(_ title: String, _ action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        buttons.append(button); return button
    }
    private func installMenu() {
        let main = NSMenu(), appItem = NSMenuItem(), editItem = NSMenuItem()
        let appMenu = NSMenu(), editMenu = NSMenu(title: "Edit")
        appMenu.addItem(withTitle: "Quit Safari Cookie Auditor", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        for (title, selector, key) in [("Cut","cut:","x"),("Copy","copy:","c"),("Paste","paste:","v"),("Select All","selectAll:","a")] {
            editMenu.addItem(withTitle: title, action: NSSelectorFromString(selector), keyEquivalent: key)
        }
        appItem.submenu = appMenu; editItem.submenu = editMenu
        main.addItem(appItem); main.addItem(editItem); NSApplication.shared.mainMenu = main
    }
    @objc private func extensionSettings() {
        guard workflow.begin(.extensionSettings) else { return }
        let identifier = Bundle.main.object(forInfoDictionaryKey: "AuditExtensionID") as? String ?? ""
        SFSafariApplication.showPreferencesForExtension(withIdentifier: identifier) { error in
            if error != nil { DispatchQueue.main.async { guard self.workflow.allows(.extensionSettings) else { return }; self.status.stringValue = "Enable Safari Cookie Auditor in Safari → Settings → Extensions." } }
        }
    }
    @objc private func standardSource() { guard workflow.begin(.edit) else { return }; source = HistoryReader.standardLocations[0]; sourceLabel.stringValue = source.path }
    @objc private func containerSource() { guard workflow.begin(.edit) else { return }; source = HistoryReader.standardLocations[1]; sourceLabel.stringValue = source.path }
    @objc private func chooseFolder() {
        let id = UUID(); guard workflow.begin(.chooseSource, id: id) else { return }; renderControls()
        defer { workflow.complete(id, succeeded: true); renderControls() }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false
        panel.message = "Select the folder containing History.db and its adjacent WAL files."
        if panel.runModal() == .OK, let url = panel.url {
            source = url.appendingPathComponent("History.db"); sourceLabel.stringValue = source.path
        }
    }
    @objc private func forget() {
        let id = UUID(); guard workflow.begin(.forget, id: id) else { return }; renderControls()
        do { try SnapshotStore.clear(); workflow.complete(id, succeeded: true); status.stringValue = "Shared history summary removed." }
        catch { workflow.complete(id, succeeded: false); status.stringValue = error.localizedDescription }
        renderControls()
    }
    @objc private func publish() {
        guard workflow.allows(.publish) else { return }
        let selected = source
        let profileID: String
        do { profileID = try HistorySnapshot.normalizedProfileID(profile.stringValue) }
        catch { status.stringValue = error.localizedDescription; return }
        let id = UUID(); guard workflow.begin(.publish, id: id) else { return }; renderControls()
        status.stringValue = "Reading a consistent history snapshot…"
        DispatchQueue.global(qos: .userInitiated).async {
            let result: String
            let succeeded: Bool
            do {
                let location = try SnapshotStore.location()
                let attempt = try SnapshotStore.beginPublication(profileID: profileID, at: location)
                do {
                    let snapshot = try HistoryReader.read(source: selected, profileID: profileID)
                    try SnapshotStore.publish(snapshot, attempt: attempt, at: location)
                    try HistorySourcePreferences(defaults: .standard).save(source: selected, profileID: profileID)
                    succeeded = true
                    result = "Published \(snapshot.hosts.count) host totals. Return to this Safari profile and click Scan."
                } catch {
                    try SnapshotStore.failPublication(attempt, message: "Refresh failed: \(error.localizedDescription)", at: location)
                    throw error
                }
            } catch { succeeded = false; result = error.localizedDescription }
            DispatchQueue.main.async {
                self.workflow.complete(id, succeeded: succeeded)
                self.status.stringValue = result; self.renderControls()
            }
        }
    }
}
