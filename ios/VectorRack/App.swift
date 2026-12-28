// Vector Rack for iOS. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
//
// The interface is the web page (index.html, app.js, style.css) shown in a WKWebView. app.js sees
// window.webkit.messageHandlers.rack and sends its messages here instead of to an AudioWorklet;
// Bridge turns them into commands for the C rack, which RackIO runs on the audio thread.
import SwiftUI
import WebKit

@main
struct VectorRackApp: App {
    var body: some Scene {
        WindowGroup { RackWebView().ignoresSafeArea().background(Color(red: 0.08, green: 0.086, blue: 0.106)) }
    }
}

struct RackWebView: UIViewRepresentable {
    func makeCoordinator() -> Bridge { Bridge() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(context.coordinator, name: "rack")
        cfg.mediaTypesRequiringUserActionForPlayback = []
        let web = WKWebView(frame: .zero, configuration: cfg)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.contentInsetAdjustmentBehavior = .never
        context.coordinator.web = web
        if let dir = Bundle.main.url(forResource: "web", withExtension: nil) {
            web.loadFileURL(dir.appendingPathComponent("index.html"), allowingReadAccessTo: dir)
        }
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {}
}
