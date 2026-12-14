import Foundation
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let message = item?.userInfo?[SFExtensionMessageKey] as? [String: Any]
        let rawProfile = item?.userInfo?[SFExtensionProfileKey]
        let profile = (rawProfile as? UUID)?.uuidString ?? "default"
        let reply: HistoryReply
        do {
            guard rawProfile == nil || rawProfile is UUID else {
                throw AuditError.message("Safari returned an unsupported profile identifier. Cleanup is disabled.")
            }
            guard message?["type"] as? String == "getHistorySummary" else { throw AuditError.message("Unsupported message.") }
            reply = SnapshotStore.reply(profileID: profile, at: try SnapshotStore.location())
        } catch {
            reply = HistoryReply(profileID: profile, ok: false, historyStatus: "unavailable", snapshot: nil, error: error.localizedDescription)
        }
        let payload: [String: Any]
        do { payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(reply)) as? [String: Any] ?? [:] }
        catch { payload = ["protocolVersion": 1, "profileID": profile, "ok": false, "error": "Cannot encode the history response."] }
        let response = NSExtensionItem()
        response.userInfo = [SFExtensionMessageKey: payload]
        context.completeRequest(returningItems: [response], completionHandler: nil)
    }
}
