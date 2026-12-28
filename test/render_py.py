# Vector Rack: renders the test inputs through Abliterator's effects (postfx.py), for test/dsp.test.mjs.
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
#
# Run with Abliterator's interpreter, isolated, from anywhere:
#   ~/Projects/abliterator/.venv/bin/python -I ~/Projects/vector-rack/test/render_py.py
# Writes raw little-endian float64 files (n x 2, interleaved) and manifest.json to _tmp/dsp/.
# It reads postfx.py and changes nothing in the Abliterator repo.

import json
import sys
from pathlib import Path

ABL = Path.home() / "Projects" / "abliterator" / "backend"
sys.path.insert(0, str(ABL))

import numpy as np                      # noqa: E402
from abliterator import postfx          # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "_tmp" / "dsp"
SR = 48000
N = 3 * SR

PLATE = {"colour": 0, "decay": 2.5, "size": 1.0, "predelay": 10.0, "damp": 0.3, "mod": 0.5, "mix": 0.5}
HALL = {"colour": 0, "size": 3.0, "damp": 0.5, "predelay": 20.0, "mod": 0.5, "mix": 0.5}
DELAY = {"time": 375.0, "feedback": 0.4, "damp": 0.4, "pingpong": 1, "mix": 0.5}
REVERB = {"size": 4.0, "damp": 0.5, "predelay": 20.0, "mix": 0.5}

# name: (class, python params, js params if they differ, mode, note)
CASES = {
    "reverb": ("reverb", REVERB, None, "samples", ""),
    "delay-pingpong": ("delay", DELAY, None, "samples", ""),
    "delay-stereo": ("delay", {**DELAY, "pingpong": 0}, None, "samples", ""),
    "plate-2020s-size1": ("plate", PLATE, None, "samples", ""),
    "plate-2020s-size2": ("plate", {**PLATE, "size": 2.0}, None, "samples", ""),
    "plate-1980s": ("plate", {**PLATE, "colour": 1}, None, "stats", ""),
    "plate-1970s": ("plate", {**PLATE, "colour": 2}, None, "stats", ""),
    "hall-2020s": ("hall", HALL, None, "stats", ""),
    "hall-1980s": ("hall", {**HALL, "colour": 1}, None, "stats", "extra"),
    "hall-1970s": ("hall", {**HALL, "colour": 2}, None, "stats", "extra"),
    # with Mod 0 the random segments are multiplied by zero, so the rest of each colour can be compared sample by sample
    "plate-1980s-mod0": ("plate", {**PLATE, "colour": 1, "mod": 0.0}, None, "samples", "extra: shelf, no modulation"),
    "plate-1970s-mod0": ("plate", {**PLATE, "colour": 2, "mod": 0.0}, None, "samples", "extra: half rate and shelf, no modulation"),
    "hall-2020s-mod0": ("hall", {**HALL, "mod": 0.0}, None, "samples", "extra: hall network, no modulation"),
    "hall-1980s-mod0": ("hall", {**HALL, "colour": 1, "mod": 0.0}, None, "samples", "extra: shelf, no modulation"),
    "hall-1970s-mod0": ("hall", {**HALL, "colour": 2, "mod": 0.0}, None, "samples", "extra: half rate and shelf, no modulation"),
    # the CHUNK clamp: Python reads predelay 2 ms as 240 samples (5 ms). The first case shows the gap, the second
    # gives JS the clamped value and should match.
    "reverb-predelay2": ("reverb", {**REVERB, "predelay": 2.0}, None, "samples", "expected FAIL: Python clamps to 240 samples"),
    "reverb-predelay2-vs-js5": ("reverb", {**REVERB, "predelay": 2.0}, {**REVERB, "predelay": 5.0}, "samples", "clamp confirmed if PASS"),
}


def inputs():
    t = np.arange(N) / SR
    imp = np.zeros((N, 2))
    imp[0] = (1.0, 0.6)
    rng = np.random.default_rng(1)
    noise = np.zeros((N, 2))
    noise[:2400] = 0.3 * rng.standard_normal((2400, 2))
    tone = np.zeros((N, 2))
    k = int(0.2 * SR)
    env = np.ones(k)
    f = int(0.005 * SR)
    env[:f] = 0.5 - 0.5 * np.cos(np.pi * np.arange(f) / f)
    env[-f:] = env[:f][::-1]
    tone[:k, 0] = 0.5 * env * np.sin(2 * np.pi * 440 * t[:k])
    tone[:k, 1] = 0.5 * env * np.sin(2 * np.pi * 440 * t[:k] + np.pi / 3)
    return {"impulse": imp, "noise": noise, "tone": tone}


def save(path: Path, a: np.ndarray):
    path.parent.mkdir(parents=True, exist_ok=True)
    np.ascontiguousarray(a, dtype="<f8").tofile(path)


def main():
    ins = inputs()
    for name, a in ins.items():
        save(OUT / "in" / f"{name}.f64", a)
    manifest = {"sr": SR, "n": N, "inputs": list(ins), "cases": {}}
    for case, (kind, p, pjs, mode, note) in CASES.items():
        for name, x in ins.items():
            fx = postfx.CLASSES[kind](2)
            fx.set(p)
            save(OUT / "py" / f"{case}.{name}.f64", fx.process(x))
        dry = 1 - 0.5 * p["mix"] if kind == "delay" else 1 - p["mix"]
        manifest["cases"][case] = {"kind": kind, "params": p, "js": pjs or p, "mode": mode, "note": note, "dry": dry}
        print(f"{case}: rendered", flush=True)
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1))
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
