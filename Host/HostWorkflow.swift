import Foundation

/// The host's interaction graph. Source/profile text is payload, not authority to
/// publish. An operation captures validated values; only its completion can settle it.
struct HostWorkflow {
    enum State: String, CaseIterable { case ready, choosingSource, publishing, published, failed, forgetting, forgotten, auditBlocked, closed }
    enum Intent: CaseIterable { case edit, chooseSource, publish, forget, extensionSettings, close }
    private(set) var state: State = .ready
    private(set) var operationID: UUID?
    var busy: Bool { [.choosingSource, .publishing, .forgetting].contains(state) }
    func allows(_ intent: Intent) -> Bool {
        state != .closed && !busy && (state != .auditBlocked || intent == .close)
    }
    mutating func blockAudit() { state = .auditBlocked; operationID = nil }
    @discardableResult mutating func begin(_ intent: Intent, id: UUID = UUID()) -> Bool {
        guard allows(intent) else { return false }
        switch intent {
        case .edit: state = .ready
        case .chooseSource: state = .choosingSource; operationID = id
        case .publish: state = .publishing; operationID = id
        case .forget: state = .forgetting; operationID = id
        case .close: state = .closed
        case .extensionSettings: break
        }
        return true
    }
    mutating func complete(_ id: UUID, succeeded: Bool) {
        guard operationID == id else { return }
        let prior = state
        operationID = nil
        if !succeeded { state = .failed }
        else {
            switch prior {
            case .choosingSource: state = .ready
            case .publishing: state = .published
            case .forgetting: state = .forgotten
            default: preconditionFailure("Completion outside a host operation")
            }
        }
    }
}
