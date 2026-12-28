# Vector Rack

**Author:** David M. Berry
**Version:** 0.2.0
**Licence:** GPL-3.0-or-later
**Live:** https://dmberry.github.io/vector-rack/

A live effects rack for the microphone in a web page, built for the iPhone. The mic goes through an echo canceller, then a chain of up to eight effects (Reverb, Plate, Hall, Delay), and out to headphones or the phone's speaker. On the speaker the echo canceller subtracts what the rack is playing from what the mic hears, so the rack's own sound is not fed back in.

All the audio runs in one `AudioWorklet` at Web Audio's 128-sample block. The rack adds no buffering of its own; the round trip is Safari's, and the top bar measures it (Measure plays three clicks and times their return; on the speaker the echo canceller's learned path gives a running figure).

- **Effects.** Reverb (an eight-line feedback delay network), Plate (Dattorro 1997, in 2020s, 1980s and 1970s colours), Hall (a longer network whose delays wander) and Delay (damped, optionally ping-pong), ported sample by sample from [Abliterator](https://github.com/vector-lab-tools/abliterator)'s `postfx.py`, with its presets. Add one with the + on any cable, drag ⋮⋮ to reorder, the blue light bypasses, ▾ for presets, double-tap a knob for its default.
- **Echo cancel.** A partitioned-block frequency-domain adaptive filter (the multidelay filter) whose block is the render quantum, so it adds no delay. Its reference is the rack's own output, delayed by the measured round trip. Learn plays 1.5 s of quiet noise to train it; Safari switches to the browser's own echo cancellation for comparison. On the speaker the output is mono, so there is one echo path to learn.
- **Dry.** Off by default: only the effects are heard, the dry voice is subtracted exactly, and latency shows only as pre-delay.
- **Tune.** A guitar tuner (YIN pitch detection, A4 adjustable 430 to 450 Hz) that mutes the rack's output while it is open.
- **Safety.** BYPASS skips the chain. CUT mutes the output in 5 ms. If the output is loud and close to a pure tone (howl-round) for 0.5 s the rack cuts itself and says so. A limiter holds peaks under −0.45 dBFS.

## The iPhone app

In Safari, iOS treats a page with the microphone open as a call: the sound goes to the earpiece at call volume and a phone icon shows. The app in `ios/` gets round that. It runs the same page in a `WKWebView`, and the audio in C (`ios/RackDSP`, a port of `rack-worklet.js` that matches it sample for sample at 48 kHz) on one RemoteIO callback, with the session in measurement mode with `defaultToSpeaker`: the bottom loudspeaker at media volume, no call treatment, and a 128-sample (2.7 ms) hardware buffer requested.

To build it you need Xcode and [XcodeGen](https://github.com/yonaskolb/XcodeGen): `cd ios && xcodegen`, open `VectorRack.xcodeproj`, choose your Apple ID as the team, and run it on the phone. A free Apple ID works; the install lasts seven days.

Parity test of the C against the worklet: `node ios/RackDSP/test/ref.js _tmp/ios-ref`, then build and run `ios/RackDSP/test/harness.c` as its header says.

## Using it

Open the link in Safari on the iPhone, tap ▶ and allow the microphone. Use headphones first; on the speaker, tap Measure, then let the echo canceller learn.
