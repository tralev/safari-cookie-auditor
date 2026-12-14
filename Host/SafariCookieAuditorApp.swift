import AppKit
import SafariServices

@main
enum SafariCookieAuditorApp {
    @MainActor static func main() {
        let application = NSApplication.shared
        let delegate = HostDelegate()
        application.delegate = delegate; application.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { application.run() }
    }
}

@MainActor
final class HostDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, NSTextFieldDelegate {
    private var workflow = HostWorkflow()
    private var window: NSWindow!
    private var activityWindow: NSWindow?
    private var source: HistorySourceAccess?
    private var audit: AuditStore?
    private let profile = NSTextField(string: "")
    private let sourceLabel = NSTextField(wrappingLabelWithString: "No history files selected.")
    private let status = NSTextField(wrappingLabelWithString: "Starting private activity recording…")
    private var buttons: [NSButton] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenu()
        do {
            let journal = try AuditStore.production(actor:"host"); audit = journal
            try journal.note(.startup); try journal.prune(); try HistoryService.removeLegacy(audit:journal)
            source = try HistorySourceAccess.load(audit:journal)
            if let source { profile.stringValue = source.profileID; sourceLabel.stringValue = "Saved access to \(source.bookmarks.count) selected history files." }
            status.stringValue = "Activity recording is ready. Choose history files and verify the Safari profile key."
        } catch { status.stringValue = error.localizedDescription; workflow.blockAudit() }
        window = NSWindow(contentRect:NSRect(x:0,y:0,width:740,height:650),styleMask:[.titled,.closable,.miniaturizable],backing:.buffered,defer:false)
        window.delegate = self; profile.delegate = self; window.title = "Safari Cookie Auditor"
        let stack = NSStackView(); stack.orientation = .vertical; stack.alignment = .leading; stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        window.contentView!.addSubview(stack)
        NSLayoutConstraint.activate([stack.leadingAnchor.constraint(equalTo:window.contentView!.leadingAnchor,constant:24),stack.trailingAnchor.constraint(equalTo:window.contentView!.trailingAnchor,constant:-24),stack.topAnchor.constraint(equalTo:window.contentView!.topAnchor,constant:24)])
        let title = label("Safari Cookie Auditor"); title.font = .systemFont(ofSize:28,weight:.bold); stack.addArrangedSubview(title)
        stack.addArrangedSubview(label("1. Enable the Safari extension, open its review and copy the profile key."))
        stack.addArrangedSubview(button("Open Safari Extension Settings",#selector(extensionSettings)))
        let sourceHelp = label("2. Choose your Safari history files (read-only).\nUsual folder: ~/Library/Safari/\nSelect History.db, History.db-wal and History.db-shm together. Do not select History.db-lock. For a standalone SQLite backup, select only its .db file.\nIn the file picker, press ⇧⌘G (Shift–Command–G), paste the folder path, then press Return. Command-click to select the three files.\nFor a different Safari profile, choose that profile’s history database.")
        sourceHelp.isSelectable = true; stack.addArrangedSubview(sourceHelp)
        stack.addArrangedSubview(button("Choose history files…",#selector(chooseSource)))
        sourceLabel.isSelectable = true; stack.addArrangedSubview(sourceLabel)
        stack.addArrangedSubview(label("If macOS denies live history access, use a consistent standalone SQLite backup. Do not copy a live database and its sidecars separately. Full Disk Access is not needed by this app."))
        profile.placeholderString = "Profile key shown by the extension"; profile.widthAnchor.constraint(equalToConstant:690).isActive = true; stack.addArrangedSubview(profile)
        let actions = NSStackView(views:[button("Read History & Publish Summary",#selector(publish)),button("Forget Summary",#selector(forget)),button("Forget Source Access",#selector(forgetSource))]); actions.spacing = 10; stack.addArrangedSubview(actions)
        stack.addArrangedSubview(button("Show Activity",#selector(showActivity)))
        status.isSelectable = true; stack.addArrangedSubview(status)
        stack.addArrangedSubview(label("Only host totals and dates are shared. Summaries expire after 24 hours; expired summaries are removed when next read. Activity is encrypted locally and retains completed records for 30 days by default. Cookie values are never logged."))
        renderControls(); window.center(); window.makeKeyAndOrderFront(nil); NSApplication.shared.activate(ignoringOtherApps:true)
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender:NSApplication) -> Bool { true }
    func applicationShouldTerminate(_ sender:NSApplication) -> NSApplication.TerminateReply {
        guard workflow.allows(.close) else { status.stringValue = "Wait for the history operation to finish."; return .terminateCancel }
        try? audit?.note(.shutdown); workflow.begin(.close); return .terminateNow
    }
    func windowShouldClose(_ sender:NSWindow) -> Bool { workflow.allows(.close) }
    func controlTextDidChange(_ notification:Notification) { recordIntent("edit-profile"); workflow.begin(.edit) }
    private func recordIntent(_ intent:String) { do { try requireAudit().note(.uiIntent,context:.init(intent:intent)) } catch { fail(error) } }
    private func requireAudit() throws -> AuditStore { guard let audit, !audit.blocked, workflow.state != .auditBlocked else { throw AuditFailure.unavailable }; return audit }
    private func fail(_ error:Error) { status.stringValue = error.localizedDescription; if error is AuditFailure || audit?.blocked == true { workflow.blockAudit() }; renderControls() }
    private func renderControls() {
        buttons.forEach {$0.isEnabled = !workflow.busy && workflow.state != .closed && workflow.state != .auditBlocked}
        profile.isEnabled = workflow.allows(.edit)
        // Keep instructions and a selected source's paths visible on this fixed-width form.
        if let stack = window?.contentView?.subviews.first as? NSStackView {
            window.contentView?.layoutSubtreeIfNeeded()
            window.setContentSize(NSSize(width:740,height:max(650,stack.fittingSize.height + 48)))
        }
    }
    private func label(_ text:String) -> NSTextField { let field = NSTextField(wrappingLabelWithString:text); field.widthAnchor.constraint(equalToConstant:690).isActive = true; return field }
    private func button(_ title:String,_ action:Selector) -> NSButton { let button = NSButton(title:title,target:self,action:action); buttons.append(button); return button }
    private func installMenu() {
        let main = NSMenu(), appItem = NSMenuItem(), editItem = NSMenuItem(); let appMenu = NSMenu(), editMenu = NSMenu(title:"Edit")
        appMenu.addItem(withTitle:"Quit Safari Cookie Auditor",action:#selector(NSApplication.terminate(_:)),keyEquivalent:"q")
        for (title,selector,key) in [("Cut","cut:","x"),("Copy","copy:","c"),("Paste","paste:","v"),("Select All","selectAll:","a")] { editMenu.addItem(withTitle:title,action:Selector(selector),keyEquivalent:key) }
        appItem.submenu = appMenu; editItem.submenu = editMenu; main.addItem(appItem); main.addItem(editItem); NSApplication.shared.mainMenu = main
    }
    @objc private func extensionSettings() {
        guard workflow.begin(.extensionSettings) else { return }
        do { let journal = try requireAudit(); let id = try journal.begin(.uiIntent,context:.init(intent:"extension-settings"))
            SFSafariApplication.showPreferencesForExtension(withIdentifier:Bundle.main.object(forInfoDictionaryKey:"AuditExtensionID") as? String ?? "") { error in
                DispatchQueue.main.async { do { try journal.finish(id,operation:.uiIntent,stage:error == nil ? "succeeded":"failed") } catch { self.fail(error) } }
            }
        } catch { fail(error) }
    }
    @objc private func chooseSource() {
        let id = UUID(); guard workflow.begin(.chooseSource,id:id) else { return }; renderControls()
        do {
            let journal = try requireAudit()
            let selected: (access: HistorySourceAccess, paths: [String])? = try journal.perform(.sourceGrant) {
                let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.canChooseFiles = true; panel.allowsMultipleSelection = true
                panel.message = "Select one .db file, plus its exact -wal and -shm sidecars for a WAL database. No folders."
                guard panel.runModal() == .OK else { return nil }
                defer { for url in panel.urls { url.stopAccessingSecurityScopedResource() } }
                return (try HistorySourceAccess.capture(panel.urls,profileID:profile.stringValue), panel.urls.map { ($0.path as NSString).abbreviatingWithTildeInPath }.sorted())
            }
            if let selected {
                source = selected.access
                sourceLabel.stringValue = "Selected files (read-only):\n" + selected.paths.joined(separator:"\n")
            }
            workflow.complete(id,succeeded:true)
        } catch { workflow.complete(id,succeeded:false); fail(error) }
        renderControls()
    }
    @objc private func forgetSource() {
        guard workflow.allows(.forget) else { return }
        do { try HistorySourceAccess.forget(audit:requireAudit()); source = nil; sourceLabel.stringValue = "Source access forgotten."; status.stringValue = "Saved source grants removed. Existing summary and trusted settings are separate." } catch { fail(error) }
    }
    @objc private func forget() {
        let id = UUID(); guard workflow.begin(.forget,id:id) else { return }; renderControls()
        do { try requireAudit().perform(.snapshotDelete) { try SnapshotStore.clear() }; workflow.complete(id,succeeded:true); status.stringValue = "Shared history summary removed." }
        catch { workflow.complete(id,succeeded:false); fail(error) }; renderControls()
    }
    @objc private func publish() {
        guard workflow.allows(.publish) else { return }
        do {
            let rootJournal = try requireAudit()
            guard let source else { throw AuditError.message("Choose the history files first.") }
            let profileID = try HistorySnapshot.normalizedProfileID(profile.stringValue)
            let choice = HistorySourceAccess(bookmarks:source.bookmarks,profileID:profileID)
            let id = UUID()
            let journal = try AuditStore.production(actor:"host",sessionID:rootJournal.sessionID,profile:profileID,runID:id.uuidString)
            try journal.note(.uiIntent,context:.init(intent:"publish"))
            guard workflow.begin(.publish,id:id) else { return }; renderControls()
            status.stringValue = "Reading selected history files with activity recording…"
            DispatchQueue.global(qos:.userInitiated).async {
                let result: Result<Int,Error> = Result {
                    let location = try SnapshotStore.location()
                    let attempt = try journal.perform(.snapshotWrite) { try SnapshotStore.beginPublication(profileID:profileID,at:location,cipher:journal) }
                    do {
                        let snapshot = try choice.withAccess(audit:journal) { url in
                            try journal.perform(.historyRead,context:.init(resource:journal.token(url.path))) { try HistoryReader.read(source:url,profileID:profileID) }
                        }
                        try journal.perform(.snapshotWrite,context:.init(snapshotID:snapshot.id,count:snapshot.hosts.count)) { try SnapshotStore.publish(snapshot,attempt:attempt,at:location,cipher:journal) }
                        try choice.save(audit:journal)
                        return snapshot.hosts.count
                    } catch {
                        if !journal.blocked { try journal.perform(.snapshotWrite) { try SnapshotStore.failPublication(attempt,message:"History refresh failed. Choose an accessible, supported source.",at:location,cipher:journal) } }
                        throw error
                    }
                }
                DispatchQueue.main.async {
                    switch result {
                    case .success(let count): self.source = choice; self.workflow.complete(id,succeeded:true); self.status.stringValue = "Published \(count) host totals. Return to this Safari profile and scan."
                    case .failure(let error): self.workflow.complete(id,succeeded:false); self.fail(error)
                    }; self.renderControls()
                }
            }
        } catch { fail(error) }
    }
    @objc private func showActivity() {
        do {
            let events = try requireAudit().activity()
            let text = events.map { "\(Date(timeIntervalSince1970:$0.time)) · \($0.actor) · \($0.operation.rawValue) · \($0.stage) · \($0.context.domain ?? "") · \($0.context.code ?? "")\nOperation \($0.operationID)" }.joined(separator:"\n\n")
            let panel = NSWindow(contentRect:NSRect(x:0,y:0,width:820,height:520),styleMask:[.titled,.closable,.resizable],backing:.buffered,defer:false)
            panel.title = "Private Activity — latest 500 records"
            let scroll = NSScrollView(frame:panel.contentView!.bounds); scroll.autoresizingMask = [.width,.height]; scroll.hasVerticalScroller = true
            let view = NSTextView(frame:scroll.bounds); view.isEditable = false; view.string = text; view.autoresizingMask = [.width]; scroll.documentView = view
            panel.contentView!.addSubview(scroll); activityWindow = panel; panel.center(); panel.makeKeyAndOrderFront(nil)
        } catch { fail(error) }
    }
}
