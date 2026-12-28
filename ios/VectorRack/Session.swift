// Vector Rack: the iOS audio session. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
import AVFoundation

/// playAndRecord in measurement mode: no voice processing and no call treatment, so iOS shows no
/// phone icon and plays at media volume. defaultToSpeaker sends it to the bottom loudspeaker when no
/// headphones are connected (plain playAndRecord would use the earpiece); Speaker forces the
/// loudspeaker even with headphones in.
enum Session {
    static func activate(speaker: Bool, lowLatency: Bool = true) throws {
        let s = AVAudioSession.sharedInstance()
        try s.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothA2DP])
        try s.setPreferredSampleRate(48000)
        try s.setPreferredIOBufferDuration(lowLatency ? 128.0 / 48000.0 : 256.0 / 48000.0)
        try s.setActive(true)
        try s.overrideOutputAudioPort(speaker ? .speaker : .none)
    }

    static func route(speaker: Bool) throws { try AVAudioSession.sharedInstance().overrideOutputAudioPort(speaker ? .speaker : .none) }

    static func sampleRate() -> Double { AVAudioSession.sharedInstance().sampleRate }

    static func deactivate() { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }

    /// What the hardware actually granted, in ms, for the latency readout.
    static func figures() -> [String: Double] {
        let s = AVAudioSession.sharedInstance()
        return ["sampleRate": s.sampleRate, "buffer": s.ioBufferDuration * 1000,
                "input": s.inputLatency * 1000, "output": s.outputLatency * 1000]
    }

    static func requestMic(_ done: @escaping (Bool) -> Void) {
        AVAudioApplication.requestRecordPermission { ok in DispatchQueue.main.async { done(ok) } }
    }
}
