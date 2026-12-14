#!/bin/zsh
set -euo pipefail
cd "${0:A:h:h}"
audit_build_dir="${AUDIT_BUILD_DIR:-$PWD/.build}"
mkdir -p "$audit_build_dir/module-cache"
node --test Tests/*.test.js
python3 Tests/project_test.py
python3 Scripts/generate_project.py --check
xcrun swiftc -module-cache-path "$audit_build_dir/module-cache" Shared/*.swift Host/HistoryReader.swift Host/HistorySourceAccess.swift Host/HostWorkflow.swift Tests/HistoryReaderTests.swift -o "$audit_build_dir/history-tests"
"$audit_build_dir/history-tests" "$audit_build_dir/native-fixtures.json"
xcrun swiftc -module-cache-path "$audit_build_dir/module-cache" Shared/*.swift Host/HistoryReader.swift Host/HistorySourceAccess.swift Tests/SecurityTests.swift -o "$audit_build_dir/security-tests"
"$audit_build_dir/security-tests"
node Tests/native-contract.mjs "$audit_build_dir/native-fixtures.json"
xcrun swiftc -typecheck -module-cache-path "$audit_build_dir/module-cache" Shared/*.swift Host/HistoryReader.swift Host/HistorySourceAccess.swift Host/HostWorkflow.swift Host/SafariCookieAuditorApp.swift
xcrun swiftc -typecheck -application-extension -module-cache-path "$audit_build_dir/module-cache" Shared/*.swift Extension/SafariWebExtensionHandler.swift
for file in Config/*.plist Config/*.entitlements SafariCookieAuditor.xcodeproj/project.pbxproj; do plutil -lint "$file"; done
for file in Extension/Resources/*.js; do node --check "$file"; done
