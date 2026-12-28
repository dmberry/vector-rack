// Vector Rack: messages between the page and the C rack. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
//
// app.js posts the same messages it would send to the AudioWorklet ({type: 'chain', ...}); they
// arrive here as dictionaries and go to the rack's command ring. Meters come back about 30 times
// a second through window.__native(...).
import Foundation
import WebKit

final class Bridge: NSObject, WKScriptMessageHandler {
    weak var web: WKWebView?
    private let io = rackio_create()
    private var running = false
    private var timer: Timer?
    private var ids: [String: UInt32] = [:]        // the page's string ids to the rack's numbers
    private var nextId: UInt32 = 1
    private var autocuts: UInt32 = 0
    private var wasMeasuring = false
    private var speaker = false

    // TYPES order in app.js, which is also the C rack's parameter order
    private static let keys: [String: (RackFxType, [String])] = [
        "reverb": (RACK_REVERB, ["size", "damp", "predelay", "mix"]),
        "plate": (RACK_PLATE, ["decay", "size", "predelay", "damp", "mod", "mix", "colour"]),
        "hall": (RACK_HALL, ["size", "damp", "predelay", "mod", "mix", "colour"]),
        "delay": (RACK_DELAY, ["time", "feedback", "damp", "mix", "pingpong"]),
    ]

    deinit { rackio_destroy(io) }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let m = message.body as? [String: Any], let type = m["type"] as? String else { return }
        let rack = rackio_rack(io)
        let b = { (k: String) -> Int32 in ((m[k] as? Bool) ?? false) ? 1 : 0 }
        let d = { (k: String) -> Double in (m[k] as? Double) ?? Double((m[k] as? Int) ?? 0) }
        switch type {
        case "start": start(speaker: (m["speaker"] as? Bool) ?? false)
        case "stop": stop()
        case "monitor":
            speaker = (m["speaker"] as? Bool) ?? false
            if running { try? Session.route(speaker: speaker) }
            if let r = rack { rack_cmd_monitor(r, speaker ? 1 : 0); rack_cmd_mute(r, b("mute")) }
        case "chain": if let r = rack { sendChain(r, m["chain"] as? [[String: Any]] ?? []) }
        case "aec":
            if let r = rack {
                rack_cmd_aec(r, (m["engine"] as? String) == "safari" ? 0 : 1, b("on"), d("strength"), d("suppress"), d("tail"), d("path"))
            }
        case "dry": if let r = rack { rack_cmd_dry(r, b("on")) }
        case "bypass": if let r = rack { rack_cmd_bypass(r, b("on")) }
        case "cut": if let r = rack { rack_cmd_cut(r, b("on")) }
        case "lowcpu": if let r = rack { rack_cmd_lowcpu(r, b("on")) }
        case "learn": if let r = rack { rack_cmd_learn(r) }
        case "measure": if let r = rack { rack_cmd_measure(r) }
        case "tone": if let r = rack { rack_cmd_tone(r) }
        case "gain": if let r = rack { rack_cmd_gain(r, d("in")) }
        case "lowcut": if let r = rack { rack_cmd_lowcut(r, d("hz")) }
        default: break
        }
    }

    private func sendChain(_ r: OpaquePointer, _ chain: [[String: Any]]) {
        var slots: [RackSlotDesc] = []
        for c in chain.prefix(Int(RACK_MAX_SLOTS)) {
            guard let sid = c["id"] as? String, let t = c["type"] as? String, let (ft, keys) = Self.keys[t] else { continue }
            if ids[sid] == nil { ids[sid] = nextId; nextId += 1 }
            var s = RackSlotDesc()
            s.id = ids[sid]!
            s.type = Int32(ft.rawValue)
            s.on = ((c["on"] as? Bool) ?? false) ? 1 : 0
            let p = c["params"] as? [String: Any] ?? [:]
            withUnsafeMutableBytes(of: &s.params) { raw in
                let a = raw.bindMemory(to: Double.self)
                for (i, k) in keys.enumerated() { a[i] = (p[k] as? Double) ?? Double((p[k] as? Int) ?? 0) }
            }
            slots.append(s)
        }
        _ = slots.withUnsafeBufferPointer { rack_cmd_chain(r, $0.baseAddress, Int32($0.count)) }
    }

    private func start(speaker: Bool) {
        self.speaker = speaker
        Session.requestMic { [weak self] ok in
            guard let self else { return }
            guard ok else { self.send(["type": "error", "message": "Microphone access was refused. Allow it in Settings, Vector Rack."]); return }
            do {
                try Session.activate(speaker: speaker)
                let sr = Session.sampleRate()
                let e = rackio_start(self.io, sr)
                if e != 0 { self.send(["type": "error", "message": "Could not start audio (\(e))."]); return }
                self.running = true
                self.autocuts = rack_autocut_count(rackio_rack(self.io))
                self.timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30, repeats: true) { [weak self] _ in self?.tick() }
                var f = Session.figures(); f["type"] = nil
                self.send(["type": "started", "figures": f])
            } catch {
                self.send(["type": "error", "message": "Could not start audio: \(error.localizedDescription)"])
            }
        }
    }

    private func stop() {
        timer?.invalidate(); timer = nil
        rackio_stop(io)
        Session.deactivate()
        running = false
        send(["type": "stopped"])
    }

    private func tick() {
        guard let r = rackio_rack(io) else { return }
        var m = RackMeters()
        var last: RackMeters?
        while rack_meters_pop(r, &m) != 0 { last = m }
        if let m = last {
            send(["type": "meters", "in": Double(m.`in`), "l": Double(m.outL), "r": Double(m.outR),
                  "cut": m.has_cut != 0 ? Double(m.cut_db) : NSNull(), "live": m.has_live != 0 ? Double(m.live_ms) : NSNull(),
                  "learning": m.learning != 0, "measuring": m.measuring != 0, "figures": Session.figures()])
            if wasMeasuring && m.measuring == 0 { finishMeasure(r) }
            wasMeasuring = m.measuring != 0
        }
        let ac = rack_autocut_count(r)
        if ac != autocuts { autocuts = ac; send(["type": "autocut"]) }
    }

    private func finishMeasure(_ r: OpaquePointer) {
        var ml: Int32 = 0, bl: Int32 = 0
        rack_measure_sizes(r, &ml, &bl)
        var mic = [Float](repeating: 0, count: Int(ml)), burst = [Float](repeating: 0, count: Int(bl))
        var starts: (Int32, Int32, Int32) = (0, 0, 0)
        let got = withUnsafeMutablePointer(to: &starts) { sp in
            sp.withMemoryRebound(to: Int32.self, capacity: 3) { rack_measure_take(r, &mic, ml, &burst, bl, $0) }
        }
        guard got != 0 else { return }
        let sr = Session.sampleRate()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var ms = 0.0; var ok: Int32 = 0
            withUnsafePointer(to: &starts) { sp in
                sp.withMemoryRebound(to: Int32.self, capacity: 3) { _ = rack_measure_lag(mic, ml, burst, bl, $0, sr, &ms, &ok) }
            }
            DispatchQueue.main.async { self?.send(["type": "measured", "ms": ms, "ok": Int(ok)]) }
        }
    }

    private func send(_ obj: [String: Any]) {
        guard let web, let data = try? JSONSerialization.data(withJSONObject: obj), let json = String(data: data, encoding: .utf8) else { return }
        web.evaluateJavaScript("window.__native && window.__native(\(json))", completionHandler: nil)
    }
}
