import Foundation
import SafariServices

final class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context:NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let rawProfile = item?.userInfo?[SFExtensionProfileKey]
        let profile = (rawProfile as? UUID)?.uuidString ?? "default"
        let payload: [String:Any]
        do {
            guard rawProfile == nil || rawProfile is UUID,
                  let message = item?.userInfo?[SFExtensionMessageKey] as? [String:Any],
                  let session = message["sessionID"] as? String, UUID(uuidString:session) != nil,
                  try JSONSerialization.data(withJSONObject:message).count <= 16_384 else { throw AuditFailure.invalid }
            let audit = try AuditStore.production(actor:"extension",sessionID:session,profile:profile)
            payload = try AuditBridge.respond(message,profile:profile,audit:audit)
        } catch {
            payload = ["protocolVersion":1,"profileID":profile,"auditOK":false,"ok":false,
                       "historyStatus":"unavailable","code":(error as? AuditFailure) == .interrupted ? "interrupted-removal":"audit-unavailable",
                       "error":(error as? AuditFailure)?.localizedDescription ?? AuditFailure.unavailable.localizedDescription]
        }
        let response = NSExtensionItem(); response.userInfo = [SFExtensionMessageKey:payload]
        context.completeRequest(returningItems:[response],completionHandler:nil)
    }
}
