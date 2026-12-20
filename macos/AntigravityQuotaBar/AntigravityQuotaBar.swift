import AppKit
import Foundation
import SwiftUI

struct UsageResponse: Decodable {
    let planType: String?
    let omni: OmniPayload?

    enum CodingKeys: String, CodingKey {
        case planType = "plan_type"
        case omni
    }
}

struct OmniPayload: Decodable {
    let gatewayVersion: String?
    let generatedAt: String?
    let concurrency: ConcurrencyInfo?
    let cooldownWaiters: [CooldownWaiter]?
    let quotaRecovery: QuotaRecoveryStatus?
    let groups: [QuotaGroup]?
    let accounts: [AccountStatus]?
    let usage: UsageTotals?

    enum CodingKeys: String, CodingKey {
        case gatewayVersion = "gateway_version"
        case generatedAt = "generated_at"
        case concurrency
        case cooldownWaiters = "cooldown_waiters"
        case quotaRecovery = "quota_recovery"
        case groups
        case accounts
        case usage
    }
}

struct QuotaRecoveryStatus: Decodable {
    let enabled: Bool
    let maxInflightWaitSeconds: Int?
    let watcherActive: Bool?
    let waitingCount: Int?
    let pendingSessions: [RecoverySessionItem]?

    enum CodingKeys: String, CodingKey {
        case enabled
        case maxInflightWaitSeconds = "max_inflight_wait_seconds"
        case watcherActive = "watcher_active"
        case waitingCount = "waiting_count"
        case pendingSessions = "pending_sessions"
    }
}

struct RecoverySessionItem: Decodable, Identifiable {
    var id: String { threadId }
    let threadId: String
    let model: String
    let quotaGroup: String
    let status: String

    enum CodingKeys: String, CodingKey {
        case threadId = "thread_id"
        case model
        case quotaGroup = "quota_group"
        case status
    }
}

struct ConcurrencyInfo: Decodable {
    let active: Int
    let max: Int
    let queued: Int
}

struct CooldownWaiter: Decodable, Identifiable {
    let id: String
    let model: String
    let round: Int
    let remainingSeconds: Int

    enum CodingKeys: String, CodingKey {
        case id, model, round
        case remainingSeconds = "remaining_seconds"
    }
}

struct QuotaGroup: Decodable, Identifiable {
    let id: String
    let displayName: String
    let buckets: [QuotaBucket]

    enum CodingKeys: String, CodingKey {
        case id
        case displayName = "display_name"
        case buckets
    }
}

struct QuotaBucket: Decodable, Identifiable {
    let id: String
    let window: String
    let label: String
    let remainingPercent: Double
    let usedPercent: Double
    let resetTime: String?
    let resetAfterSeconds: Int

    enum CodingKeys: String, CodingKey {
        case id, window, label
        case remainingPercent = "remaining_percent"
        case usedPercent = "used_percent"
        case resetTime = "reset_time"
        case resetAfterSeconds = "reset_after_seconds"
    }
}

struct AccountStatus: Decodable, Identifiable {
    let id: String
    let label: String
    let providerType: String
    let plan: String?
    let healthState: String
    let cooldownSeconds: Int
    let totalTokens: Int
    let requests: Int

    enum CodingKeys: String, CodingKey {
        case id, label, plan, requests
        case providerType = "provider_type"
        case healthState = "health_state"
        case cooldownSeconds = "cooldown_seconds"
        case totalTokens = "total_tokens"
    }
}

struct UsageTotals: Decodable {
    let clientRequests: Int?
    let requests: Int?
    let totalTokens: Int?

    enum CodingKeys: String, CodingKey {
        case clientRequests = "client_requests"
        case requests
        case totalTokens = "total_tokens"
    }
}

@MainActor
final class QuotaStore: ObservableObject {
    @Published var payload: UsageResponse?
    @Published var isOnline = false
    @Published var isLoading = false
    @Published var lastUpdated: Date?
    @Published var errorMessage: String?

    private let baseURLString: String
    private let endpointURL: URL
    let gatewayDisplayHost: String
    private var pollTask: Task<Void, Never>?

    init() {
        let base = ProcessInfo.processInfo.environment["ANTIGRAVITY_GATEWAY_URL"] ?? "http://127.0.0.1:9897"
        let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        let fallbackBase = "http://127.0.0.1:9897"
        let fallbackURL = URL(string: "\(fallbackBase)/v1/codex-usage")!
        if let parsed = URL(string: "\(trimmed)/v1/codex-usage"),
           let scheme = parsed.scheme?.lowercased(),
           (scheme == "http" || scheme == "https"),
           parsed.host != nil {
            self.baseURLString = trimmed
            self.endpointURL = parsed
            self.gatewayDisplayHost = trimmed.replacingOccurrences(of: "http://", with: "").replacingOccurrences(of: "https://", with: "")
        } else {
            self.baseURLString = fallbackBase
            self.endpointURL = fallbackURL
            self.gatewayDisplayHost = "127.0.0.1:9897"
        }
        startPolling()
    }

    func setAutoResume(enabled: Bool) async {
        guard let url = URL(string: "\(baseURLString)/v1/codex-recovery/config") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["enabled": enabled])
        req.timeoutInterval = 4
        _ = try? await URLSession.shared.data(for: req)
        await refresh()
    }

    func checkRecoveryNow() async {
        guard let url = URL(string: "\(baseURLString)/v1/codex-recovery/check") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        _ = try? await URLSession.shared.data(for: req)
        await refresh()
    }

    deinit {
        pollTask?.cancel()
    }

    func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { break }
                await self.refresh()
                try? await Task.sleep(nanoseconds: 6_000_000_000)
            }
        }
    }

    func refresh() async {
        isLoading = true
        defer { isLoading = false }
        var req = URLRequest(url: endpointURL)
        req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        req.timeoutInterval = 4
        do {
            let (data, resp) = try await URLSession.shared.data(for: req)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                isOnline = false
                errorMessage = "网关返回异常状态"
                return
            }
            let decoded = try JSONDecoder().decode(UsageResponse.self, from: data)
            payload = decoded
            isOnline = true
            errorMessage = nil
            lastUpdated = Date()
        } catch {
            isOnline = false
            errorMessage = "未连接到本机网关 (\(gatewayDisplayHost))"
        }
    }

    var geminiFiveHourPercent: Int? {
        guard let gem = payload?.omni?.groups?.first(where: { $0.id == "gemini" }),
              let b = gem.buckets.first(where: { $0.window == "5h" }) else { return nil }
        return Int(b.remainingPercent.rounded())
    }

    var geminiWeeklyPercent: Int? {
        guard let gem = payload?.omni?.groups?.first(where: { $0.id == "gemini" }),
              let b = gem.buckets.first(where: { $0.window == "weekly" }) else { return nil }
        return Int(b.remainingPercent.rounded())
    }

    var waitersCount: Int {
        payload?.omni?.cooldownWaiters?.count ?? 0
    }

    var menuBarText: String {
        if !isOnline { return "--" }
        if waitersCount > 0 {
            let minSec = payload?.omni?.cooldownWaiters?.map(\.remainingSeconds).min() ?? 0
            return "等\(minSec)s"
        }
        if let h5 = geminiFiveHourPercent {
            return "\(h5)%"
        }
        return "OK"
    }

    var menuBarSymbol: String {
        if !isOnline { return "bolt.slash.fill" }
        if waitersCount > 0 { return "hourglass" }
        return "bolt.fill"
    }
}

func formatDuration(_ sec: Int) -> String {
    if sec <= 0 { return "满额" }
    let d = sec / 86400
    let h = (sec % 86400) / 3600
    let m = (sec % 3600) / 60
    if d > 0 { return "\(d)天 \(h)小时后重置" }
    if h > 0 { return "\(h)小时 \(m)分后重置" }
    return "\(max(1, m))分钟后重置"
}

func formatCompactNumber(_ n: Int) -> String {
    if n >= 1_000_000_000 { return String(format: "%.2fB", Double(n) / 1e9) }
    if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1e6) }
    if n >= 1_000 { return String(format: "%.1fK", Double(n) / 1e3) }
    return "\(n)"
}

func tintForPercent(_ pct: Double) -> Color {
    if pct >= 40 { return .green }
    if pct >= 15 { return .orange }
    return .red
}

struct QuotaPopoverView: View {
    @ObservedObject var store: QuotaStore

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            headerSection

            if let waiters = store.payload?.omni?.cooldownWaiters, !waiters.isEmpty {
                let minSec = waiters.map(\.remainingSeconds).min() ?? 0
                HStack(spacing: 8) {
                    Image(systemName: "hourglass")
                        .foregroundStyle(.orange)
                    Text("\(waiters.count) 个 Codex 会话正在静默排队等待冷却（最快 \(minSec)s 续跑）")
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.orange.opacity(0.14), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            if store.isOnline, let omni = store.payload?.omni {
                metricsRow(omni)

                if let groups = omni.groups, !groups.isEmpty {
                    ForEach(groups) { group in
                        groupCard(group)
                    }
                }

                if let recovery = omni.quotaRecovery {
                    recoveryCard(recovery)
                }

                if let accounts = omni.accounts, !accounts.isEmpty {
                    accountsCard(accounts)
                }
            } else {
                VStack(spacing: 6) {
                    Image(systemName: "bolt.slash")
                        .font(.title2)
                        .foregroundStyle(.secondary)
                    Text(store.errorMessage ?? "正在连接本机 Antigravity Gateway...")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 20)
            }

            Divider()
            footerSection
        }
        .padding(14)
        .frame(width: 326)
    }

    private var headerSection: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(store.isOnline ? (store.waitersCount > 0 ? Color.orange : Color.green) : Color.red)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 1) {
                Text("Antigravity 额度")
                    .font(.headline)
                if let ver = store.payload?.omni?.gatewayVersion {
                    Text("Gateway v\(ver) · 冷却排队保护")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                } else {
                    Text(store.gatewayDisplayHost)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer()
            Button {
                Task { await store.refresh() }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12, weight: .semibold))
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
            .help("立即刷新")
        }
    }

    private func metricsRow(_ omni: OmniPayload) -> some View {
        HStack(spacing: 8) {
            metricTile(
                title: "并发槽位",
                value: "\(omni.concurrency?.active ?? 0)/\(omni.concurrency?.max ?? 12)"
            )
            metricTile(
                title: "排队 / 冷却",
                value: "\(omni.concurrency?.queued ?? 0) / \(omni.cooldownWaiters?.count ?? 0)"
            )
            metricTile(
                title: "总 Token",
                value: formatCompactNumber(omni.usage?.totalTokens ?? 0)
            )
        }
    }

    private func metricTile(title: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
                .font(.caption2)
                .foregroundStyle(.secondary)
            Text(value)
                .font(.system(size: 13, weight: .semibold, design: .rounded))
                .monospacedDigit()
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }

    private func groupCard(_ group: QuotaGroup) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(group.displayName)
                .font(.subheadline.weight(.semibold))

            ForEach(group.buckets) { bucket in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(bucket.label)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Text(String(format: "%.1f%%", bucket.remainingPercent))
                            .font(.caption.weight(.semibold))
                            .monospacedDigit()
                            .foregroundStyle(tintForPercent(bucket.remainingPercent))
                        Spacer()
                        Text(formatDuration(bucket.resetAfterSeconds))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule()
                                .fill(.quaternary.opacity(0.6))
                            Capsule()
                                .fill(tintForPercent(bucket.remainingPercent))
                                .frame(width: max(4, geo.size.width * CGFloat(min(100, max(0, bucket.remainingPercent)) / 100.0)))
                        }
                    }
                    .frame(height: 6)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func recoveryCard(_ recovery: QuotaRecoveryStatus) -> some View {
        let waiting = (recovery.pendingSessions ?? []).filter { $0.status == "waiting_quota" }
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("额度恢复自动续跑")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button(recovery.enabled ? "已开启" : "已关闭") {
                    Task { await store.setAutoResume(enabled: !recovery.enabled) }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                Button("检查") {
                    Task { await store.checkRecoveryNow() }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
            }
            if waiting.isEmpty {
                Text("无等待恢复的中断会话 · 短冷却在线保活")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            } else {
                Text("\(waiting.count) 个中断会话等待额度重置自动重启")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(.orange)
                ForEach(waiting.prefix(3)) { s in
                    Text("• \(String(s.threadId.prefix(8))) · \(s.model) (\(s.quotaGroup))")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func accountsCard(_ accounts: [AccountStatus]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("账号池 (\(accounts.count))")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Text("已脱敏")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            ForEach(accounts) { acc in
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(acc.label)
                            .font(.system(size: 11, design: .monospaced))
                        Text("\(acc.plan ?? acc.providerType) · \(formatCompactNumber(acc.totalTokens)) tok")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    if acc.cooldownSeconds > 0 {
                        Text("冷却 \(acc.cooldownSeconds)s")
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.orange.opacity(0.18), in: Capsule())
                            .foregroundStyle(.orange)
                    } else {
                        Text(acc.healthState == "available" ? "健康" : acc.healthState)
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background((acc.healthState == "available" ? Color.green : Color.red).opacity(0.16), in: Capsule())
                            .foregroundStyle(acc.healthState == "available" ? .green : .red)
                    }
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private var footerSection: some View {
        HStack {
            if let ts = store.lastUpdated {
                Text("更新于 \(ts.formatted(date: .omitted, time: .standard))")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .monospacedDigit()
            } else {
                Text("每 6 秒自动刷新")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("退出") {
                NSApplication.shared.terminate(nil)
            }
            .buttonStyle(.plain)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
    }
}

@main
struct AntigravityQuotaBarApp: App {
    @StateObject private var store = QuotaStore()

    var body: some Scene {
        MenuBarExtra {
            QuotaPopoverView(store: store)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: store.menuBarSymbol)
                Text(store.menuBarText)
                    .monospacedDigit()
            }
        }
        .menuBarExtraStyle(.window)
    }
}
