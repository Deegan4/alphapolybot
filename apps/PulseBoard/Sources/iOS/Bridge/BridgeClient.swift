import Foundation
import Observation
import UIKit

/// Talks to scripts/bridge-relay.mjs over the tailnet: receives bot state, sends commands.
@MainActor
@Observable
final class BridgeClient {
    enum Link: Equatable {
        case unpaired
        case connecting
        case relayOnly      // relay reachable, bot tab offline
        case live
        case failed(String)
    }

    struct Toast: Identifiable, Equatable {
        enum Kind { case trade, success, error, info }
        let id = UUID()
        let kind: Kind
        let title: String
        let detail: String?
    }

    private(set) var link: Link = .unpaired
    private(set) var snapshot: BotSnapshot?
    private(set) var activity: [ActivityInfo] = []
    private(set) var busy: Set<String> = []
    var toast: Toast?

    private(set) var host: String = UserDefaults.standard.string(forKey: "bridge.host") ?? ""
    @ObservationIgnored private var token: String? = Keychain.read("token")
    @ObservationIgnored private var task: URLSessionWebSocketTask?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var waiting: [String: CheckedContinuation<AckResult, Never>] = [:]
    @ObservationIgnored private let decoder = JSONDecoder()

    struct AckResult {
        let ok: Bool
        let error: String?
    }

    var isPaired: Bool { !host.isEmpty && token != nil }
    var botOnline: Bool { link == .live }

    // MARK: - Pairing

    /// Accepts `pulseboard://pair?host=…&token=…`.
    @discardableResult
    func pair(url: URL) -> Bool {
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = comps.queryItems?.first(where: { $0.name == "host" })?.value,
              let token = comps.queryItems?.first(where: { $0.name == "token" })?.value else { return false }
        pair(host: host, token: token)
        return true
    }

    func pair(host: String, token: String) {
        let h = host.trimmingCharacters(in: .whitespacesAndNewlines)
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !h.isEmpty, !t.isEmpty else { return }
        self.host = h
        self.token = t
        UserDefaults.standard.set(h, forKey: "bridge.host")
        Keychain.write("token", t)
        show(.success, "Paired", h)
        connect()
    }

    // MARK: - Connection

    func connect() {
        guard isPaired, let token else {
            print("[bridge] not paired")
            link = .unpaired
            return
        }
        generation += 1
        let gen = generation
        task?.cancel(with: .goingAway, reason: nil)

        var comps = URLComponents()
        let parts = host.split(separator: ":")
        let name = String(parts.first ?? "")
        // Tailnet hostnames get the relay's Tailscale cert (wss on 4443); bare IPs are a local simulator relay.
        let isIP = name.allSatisfy { $0.isNumber || $0 == "." }
        comps.scheme = isIP ? "ws" : "wss"
        comps.host = name
        comps.port = parts.count > 1 ? Int(parts[1]) : (isIP ? 4010 : 4443)
        comps.path = "/client"
        comps.queryItems = [URLQueryItem(name: "token", value: token)]
        guard let url = comps.url else {
            link = .failed("Bad host")
            return
        }

        print("[bridge] connecting to \(comps.host ?? "?"):\(comps.port ?? 0)")
        if link != .live && link != .relayOnly { link = .connecting }
        let t = URLSession.shared.webSocketTask(with: url)
        t.maximumMessageSize = 4 * 1024 * 1024
        task = t
        t.resume()
        Task { await receive(t, gen: gen) }
    }

    private func receive(_ t: URLSessionWebSocketTask, gen: Int) async {
        while gen == generation {
            do {
                let msg = try await t.receive()
                guard case .string(let text) = msg else { continue }
                handle(text)
            } catch {
                guard gen == generation else { return }
                // Never log `error` itself: its userInfo carries the URL, which includes the token.
                print("[bridge] socket failed: \((error as NSError).domain) \((error as NSError).code)")
                link = .failed(error.localizedDescription)
                failAllWaiting("Connection lost")
                try? await Task.sleep(nanoseconds: 2_500_000_000)
                if gen == generation { connect() }
                return
            }
        }
    }

    private func handle(_ text: String) {
        guard let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = obj["t"] as? String else { return }

        switch type {
        case "hello":
            link = (obj["botOnline"] as? Bool) == true ? .live : .relayOnly
            if let s = decode(BotSnapshot.self, obj["snapshot"]) { snapshot = s }
            if let a = decode([ActivityInfo].self, obj["activity"]) { activity = a }
        case "bot":
            let online = (obj["online"] as? Bool) == true
            link = online ? .live : .relayOnly
            if !online { show(.error, "Bot tab went offline", "Reopen localhost:4000 on your Mac") }
        case "snapshot":
            if let s = decode(BotSnapshot.self, obj["data"]) {
                snapshot = s
                if link != .live { link = .live }
            }
        case "activity":
            guard let a = decode(ActivityInfo.self, obj["data"]) else { return }
            activity.insert(a, at: 0)
            if activity.count > 200 { activity.removeLast(activity.count - 200) }
            if a.isTrade {
                show(.trade, a.type == "sell" ? "SELL" : "TRADE", a.message)
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } else if a.type == "error" {
                UINotificationFeedbackGenerator().notificationOccurred(.warning)
            }
        case "activityBatch":
            if let a = decode([ActivityInfo].self, obj["data"]) { activity = a }
        case "ack":
            guard let id = obj["id"] as? String, let cont = waiting.removeValue(forKey: id) else { return }
            cont.resume(returning: AckResult(ok: (obj["ok"] as? Bool) == true, error: obj["error"] as? String))
        default:
            break
        }
    }

    private func decode<T: Decodable>(_ type: T.Type, _ value: Any?) -> T? {
        guard let value, !(value is NSNull),
              let data = try? JSONSerialization.data(withJSONObject: value) else { return nil }
        return try? decoder.decode(T.self, from: data)
    }

    // MARK: - Commands

    /// Sends a command and waits for the bot's ack. `key` marks a control as busy while in flight.
    @discardableResult
    func send(_ cmd: String, _ args: [String: Any] = [:], key: String? = nil, success: String? = nil) async -> Bool {
        guard let task, link == .live else {
            show(.error, "Bot offline", "Command not sent")
            return false
        }
        let id = UUID().uuidString
        let body: [String: Any] = ["t": "cmd", "id": id, "cmd": cmd, "args": args]
        guard let data = try? JSONSerialization.data(withJSONObject: body) else { return false }

        if let key { busy.insert(key) }
        defer { if let key { busy.remove(key) } }

        let result: AckResult = await withCheckedContinuation { cont in
            waiting[id] = cont
            task.send(.string(String(decoding: data, as: UTF8.self))) { [weak self] error in
                guard let error else { return }
                Task { @MainActor in
                    self?.waiting.removeValue(forKey: id)?.resume(returning: AckResult(ok: false, error: error.localizedDescription))
                }
            }
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 35_000_000_000)
                self?.waiting.removeValue(forKey: id)?.resume(returning: AckResult(ok: false, error: "Timed out"))
            }
        }

        if result.ok {
            if let success { show(.success, success, nil) }
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        } else {
            show(.error, "Failed", result.error)
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        }
        return result.ok
    }

    private func failAllWaiting(_ reason: String) {
        let all = waiting
        waiting.removeAll()
        for cont in all.values { cont.resume(returning: AckResult(ok: false, error: reason)) }
    }

    func show(_ kind: Toast.Kind, _ title: String, _ detail: String?) {
        toast = Toast(kind: kind, title: title, detail: detail)
    }
}
