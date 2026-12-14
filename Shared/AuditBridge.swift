import Foundation

/// Validated messages only. The Safari handler supplies profile/actor identity.
/// No command accepts a filesystem path, SQL, cookie value or opaque log payload.
enum AuditBridge {
    static func context(_ raw: Any?) throws -> AuditContext {
        guard let raw else { return .init() }
        guard let dictionary = raw as? [String:Any], Set(dictionary.keys).isSubset(of:["domain","resource","runID","snapshotID","policyRevision","intent","code","count","durationMs"]) else { throw AuditFailure.invalid }
        let bytes = try JSONSerialization.data(withJSONObject:dictionary)
        guard bytes.count <= 2048 else { throw AuditFailure.invalid }
        let result = try JSONDecoder().decode(AuditContext.self,from:bytes); try result.validate(); return result
    }
    static func encoded<T: Encodable>(_ value:T) throws -> Any { try JSONSerialization.jsonObject(with:JSONEncoder().encode(value)) }
    static func respond(_ message:[String:Any], profile:String, audit:AuditStore) throws -> [String:Any] {
        guard let type = message["type"] as? String else { throw AuditFailure.invalid }
        let common: Set<String> = ["type","sessionID"]
        let fields: [String:Set<String>] = ["audit.open":[],"audit.begin":["operation","context"],"audit.finish":["operation","operationID","stage","context"],"audit.activity":["before"],"audit.export":["before"],"audit.clear":[],"audit.retention":["days"],"audit.recover":["operationIDs"],"getHistorySummary":[]]
        guard let allowed = fields[type], Set(message.keys).isSubset(of:common.union(allowed)) else { throw AuditFailure.invalid }
        var result: [String:Any] = ["auditOK":true,"protocolVersion":1,"profileID":profile]
        switch type {
        case "audit.open":
            try audit.note(.startup); try audit.prune()
            result["pending"] = try audit.pendingMutations()
        case "audit.begin":
            guard let name = message["operation"] as? String, let operation = AuditOperation(rawValue:name), AuditOperation.browserAllowed.contains(operation) else { throw AuditFailure.invalid }
            result["operationID"] = try audit.begin(operation,context:context(message["context"]))
        case "audit.finish":
            guard let name = message["operation"] as? String, let operation = AuditOperation(rawValue:name), AuditOperation.browserAllowed.contains(operation), let id = message["operationID"] as? String, let stage = message["stage"] as? String else { throw AuditFailure.invalid }
            try audit.finish(id,operation:operation,stage:stage,context:context(message["context"]))
        case "getHistorySummary":
            return try audit.perform(.nativeMessage) {
                var reply = try encoded(HistoryService.reply(audit:audit,profileID:profile)) as! [String:Any]
                reply["auditOK"] = true; return reply
            }
        case "audit.activity", "audit.export":
            let before = message["before"] as? Int64
            guard message["before"] == nil || (before != nil && before! > 0) else { throw AuditFailure.invalid }
            var records = try audit.activity(before:before)
            if records.count == 500 { result["nextBefore"] = records.last!.sequence! }
            if type == "audit.export" {
                try audit.note(.activityExport,context:.init(code:"redacted-display",count:records.count))
                records = records.map { AuditEvent(schemaVersion:$0.schemaVersion,eventID:$0.eventID,operationID:$0.operationID,sessionID:$0.sessionID,actor:$0.actor,operation:$0.operation,stage:$0.stage,time:$0.time,profileToken:"redacted",build:$0.build,context:AuditContext(intent:$0.context.intent,code:$0.context.code,count:$0.context.count,durationMs:$0.context.durationMs),sequence:$0.sequence) }
            }
            result["events"] = try encoded(records); result["pending"] = try audit.pendingMutations(); result["retentionDays"] = try audit.retentionDays()
        case "audit.clear": try audit.prune(clear:true)
        case "audit.retention":
            guard let days = message["days"] as? Int else { throw AuditFailure.invalid }; try audit.retain(days:days)
        case "audit.recover":
            guard let ids = message["operationIDs"] as? [String] else { throw AuditFailure.invalid }; try audit.acknowledge(ids)
        default: throw AuditFailure.invalid
        }
        return result
    }
}
