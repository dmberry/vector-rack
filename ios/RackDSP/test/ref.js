// Vector Rack: reference renders from rack-worklet.js for the C port's parity test.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
//   node ios/RackDSP/test/ref.js [outdir]          (SR=44100 in the environment for another rate)
// Writes, for each scenario, into _tmp/ios-ref/ (or outdir):
//   NAME.script      blocks, room, call pattern and messages, read by harness.c
//   NAME.src.f32     the source signal (float32), before any room echo
//   NAME.outL.f32    the worklet's output, left and right (float32)
//   NAME.outR.f32
//   NAME.events.txt  the worklet's port messages: meters, autocut, measure
//   NAME.mic.f32     the measurement's mic recording, if the scenario measures
// and index.txt with the scenario names.
//
// Speaker scenarios close the loop: the input is the source plus the processor's own left output
// (float32) delayed by `lag` samples and filtered by an FIR, as a phone's speaker reaches its mic.

'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, '_tmp', 'ios-ref'));
fs.mkdirSync(OUT, { recursive: true });

globalThis.sampleRate = Number(process.env.SR || 48000);   // SR=44100 renders the same scenarios at another rate
require(path.join(ROOT, 'rack-worklet.js'));
const R = globalThis.__rack;
const SR = globalThis.sampleRate, N = R.N;

// TYPES in app.js: names in order, and defaults
const TYPES = {
  reverb: [['size', 4], ['damp', 0.5], ['predelay', 20], ['mix', 1]],
  plate: [['decay', 2.5], ['size', 1], ['predelay', 10], ['damp', 0.3], ['mod', 0.5], ['mix', 1], ['colour', 0]],
  hall: [['size', 3], ['damp', 0.5], ['predelay', 20], ['mod', 0.5], ['mix', 1], ['colour', 0]],
  delay: [['time', 375], ['feedback', 0.4], ['damp', 0.4], ['mix', 1], ['pingpong', 1]],
};
const TYPE_IDX = { reverb: 0, plate: 1, hall: 2, delay: 3 };
const slot = (id, type, on, over) => ({ id, type, on, params: { ...Object.fromEntries(TYPES[type]), ...(over || {}) } });
const sec = (s) => Math.round(s * SR / N);           // seconds to a block index

// ---- deterministic sources ----
function lcg(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function music(len, seed, amp) {                     // plucked tones with harmonics, noise bursts, and silences
  const x = new Float64Array(len), r = lcg(seed);
  let t = 0;
  while (t < len) {
    const dur = Math.floor((0.15 + 0.5 * r()) * SR), f = 110 * Math.pow(2, Math.floor(r() * 36) / 12), kind = r();
    for (let i = 0; i < dur && t + i < len; i++) {
      const env = Math.exp(-i / (0.12 * SR)) * Math.min(1, i / 48);
      let v = 0;
      if (kind < 0.75) for (let h = 1; h <= 5; h++) v += Math.sin(2 * Math.PI * f * h * i / SR) / h;
      else v = (r() * 2 - 1) * 1.5;
      x[t + i] += amp * env * v;
    }
    t += dur;
    if (r() < 0.2) t += Math.floor(r() * 0.4 * SR);  // a gap, so tails ring out into silence
  }
  return Float32Array.from(x);
}
function sine(len, f, amp) { const x = new Float32Array(len); for (let i = 0; i < len; i++) x[i] = amp * Math.sin(2 * Math.PI * f * i / SR); return x; }
function silenceThen(len, startSec, src) { const x = new Float32Array(len); const s0 = Math.round(startSec * SR); for (let i = s0; i < len; i++) x[i] = src[i - s0]; return x; }
function roomTaps(n, seed, g) { const r = lcg(seed), h = new Float64Array(n); for (let k = 0; k < n; k++) h[k] = g * Math.exp(-k / 10) * (k === 0 ? 1 : r() * 2 - 1); return Array.from(h); }

// ---- message serialisation for harness.c ----
function line(b, d) {
  switch (d.type) {
    case 'chain': return `msg ${b} chain ${d.chain.length} ` + d.chain.map((c) => `${c.id} ${TYPE_IDX[c.type]} ${c.on ? 1 : 0} ${TYPES[c.type].length} ` + TYPES[c.type].map(([k]) => String(c.params[k])).join(' ')).join(' ');
    case 'aec': return `msg ${b} aec ${d.engine === 'rack' ? 1 : 0} ${d.on ? 1 : 0} ${d.strength} ${d.suppress} ${d.tail} ${d.path}`;
    case 'monitor': return `msg ${b} monitor ${d.speaker ? 1 : 0} ${d.mute ? 1 : 0}`;
    case 'lowcut': return `msg ${b} lowcut ${d.hz}`;
    case 'dry': case 'bypass': case 'cut': case 'lowcpu': return `msg ${b} ${d.type} ${d.on ? 1 : 0}`;
    case 'gain': return `msg ${b} gain ${d.in}`;
    default: return `msg ${b} ${d.type}`;
  }
}
// the worklet's chain message uses string ids; the C side numeric ones
const toWorklet = (d) => d.type === 'chain' ? { type: 'chain', chain: d.chain.map((c) => ({ ...c, id: 's' + c.id, params: { ...c.params } })) } : { ...d };

const AEC0 = { type: 'aec', engine: 'rack', on: true, strength: 0.5, tail: 80, path: 0, suppress: 0.6 };

// ---- scenarios ----
const S = [];
const add = (name, seconds, src, msgs, opt = {}) => S.push({ name, blocks: Math.ceil(seconds * SR / N), src, msgs, room: opt.room || null, calls: opt.calls || 'var' });
const len = (s) => Math.ceil(s * SR / N) * N;

add('reverb_glides', 5, music(len(5), 1, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'reverb', true)] }],
  [sec(1), { type: 'chain', chain: [slot(1, 'reverb', true, { size: 8, damp: 0.2, mix: 0.7 })] }],
  [sec(2), { type: 'chain', chain: [slot(1, 'reverb', true, { size: 8, damp: 0.2, mix: 0.7, predelay: 80 })] }],
  [sec(2) + 3, { type: 'chain', chain: [slot(1, 'reverb', true, { size: 1, damp: 0.9, mix: 0.7, predelay: 80 })] }],
  [sec(3), { type: 'chain', chain: [slot(1, 'reverb', false, { size: 1, damp: 0.9, mix: 0.7, predelay: 80 })] }],
  [sec(3.5), { type: 'chain', chain: [slot(1, 'reverb', true, { size: 1, damp: 0.9, mix: 0.7, predelay: 80 })] }],
]);
for (const ci of [0, 1, 2]) {
  add(`plate_c${ci}`, 4, music(len(4), 2 + ci, 0.06), [
    [0, { type: 'chain', chain: [slot(1, 'plate', true, { colour: ci, mod: 0.7 })] }],
    [sec(1.5), { type: 'chain', chain: [slot(1, 'plate', true, { colour: ci, mod: 1, decay: 6, damp: 0.6 })] }],
    [sec(2.5), { type: 'chain', chain: [slot(1, 'plate', true, { colour: ci, mod: 1, decay: 6, damp: 0.6, size: 1.6 })] }],
    [sec(2.5) + 2, { type: 'chain', chain: [slot(1, 'plate', true, { colour: ci, mod: 1, decay: 1, damp: 0.6, size: 1.6 })] }],
  ]);
  add(`hall_c${ci}`, 4, music(len(4), 5 + ci, 0.06), [
    [0, { type: 'chain', chain: [slot(1, 'hall', true, { colour: ci, mod: 0.8 })] }],
    [sec(1.5), { type: 'chain', chain: [slot(1, 'hall', true, { colour: ci, mod: 1, size: 9, damp: 0.3 })] }],
    [sec(2.5), { type: 'chain', chain: [slot(1, 'hall', true, { colour: ci, mod: 1, size: 9, damp: 0.3, predelay: 45 })] }],
  ]);
}
add('plate_colour_switch', 4.5, music(len(4.5), 9, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'plate', true, { colour: 0 })] }],
  [sec(1.5), { type: 'chain', chain: [slot(1, 'plate', true, { colour: 2 })] }],
  [sec(3), { type: 'chain', chain: [slot(1, 'plate', true, { colour: 1 })] }],
]);
add('hall_colour_switch', 4.5, music(len(4.5), 10, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'hall', true, { colour: 1, mod: 1 })] }],
  [sec(1.5), { type: 'chain', chain: [slot(1, 'hall', true, { colour: 2, mod: 1 })] }],
  [sec(3), { type: 'chain', chain: [slot(1, 'hall', true, { colour: 0, mod: 1 })] }],
]);
add('delay_normal', 4, music(len(4), 11, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 0, time: 250 })] }],
  [sec(1), { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 0, time: 250, feedback: 0.8, damp: 0.1, mix: 0.6 })] }],
  [sec(2), { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 0, time: 120, feedback: 0.8, damp: 0.1, mix: 0.6 })] }],
]);
add('delay_pingpong', 4, music(len(4), 12, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 1, time: 375 })] }],
  [sec(1.2), { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 1, time: 900, feedback: 0.6 })] }],
  [sec(2.4), { type: 'chain', chain: [slot(1, 'delay', true, { pingpong: 0, time: 900, feedback: 0.6 })] }],
]);
{
  const a = slot(1, 'reverb', true, { size: 2.5, mix: 0.5 }), b = slot(2, 'plate', true, { colour: 1, mix: 0.6 }),
    c = slot(3, 'hall', true, { colour: 2, mix: 0.5, mod: 0.9 }), d = slot(4, 'delay', true, { time: 300, mix: 0.4 });
  const off = (s) => ({ ...s, on: false });
  add('chain4', 7.5, music(len(7.5), 13, 0.05), [
    [0, { type: 'chain', chain: [a, b, c, d] }],
    [sec(1), { type: 'dry', on: true }],
    [sec(2), { type: 'dry', on: false }],
    [sec(2.5), { type: 'chain', chain: [a, off(b), c, d] }],
    [sec(3), { type: 'chain', chain: [d, c, off(b), a] }],
    [sec(3.5), { type: 'chain', chain: [d, a] }],
    [sec(4), { type: 'chain', chain: [d, slot(5, 'plate', true, { colour: 2 }), a] }],
    [sec(4.5), { type: 'bypass', on: true }],
    [sec(5), { type: 'bypass', on: false }],
    [sec(5.5), { type: 'cut', on: true }],
    [sec(6), { type: 'cut', on: false }],
    [sec(6.5), { type: 'gain', in: 24 }],
  ]);
  add('chain8', 2.5, music(len(2.5), 14, 0.04), [
    [0, { type: 'chain', chain: [slot(1, 'reverb', true, { mix: 0.3 }), slot(2, 'plate', true, { mix: 0.3 }), slot(3, 'hall', true, { mix: 0.3, colour: 1 }), slot(4, 'delay', true, { mix: 0.3 }),
      slot(5, 'reverb', true, { mix: 0.3, size: 1 }), slot(6, 'plate', true, { mix: 0.3, colour: 2 }), slot(7, 'hall', true, { mix: 0.3, colour: 2 }), slot(8, 'delay', true, { mix: 0.3, time: 80, pingpong: 0 })] }],
    [sec(0.5), { type: 'dry', on: true }],
    [sec(1.5), { type: 'chain', chain: [slot(9, 'delay', true, { mix: 0.3 }), slot(8, 'delay', true, { mix: 0.3, time: 80, pingpong: 0 }), slot(1, 'reverb', true, { mix: 0.3 })] }],
  ]);
}
add('lowcpu', 3, music(len(3), 15, 0.06), [
  [0, { type: 'lowcpu', on: true }],
  [0, { type: 'chain', chain: [slot(1, 'hall', true, { colour: 1, mod: 1 }), slot(2, 'plate', true, { colour: 2, mod: 1 })] }],
  [sec(1.5), { type: 'lowcpu', on: false }],
  [sec(2.2), { type: 'lowcpu', on: true }],
]);
add('autocut_tone', 4.5, sine(len(4.5), 523.25, 0.2), [
  [0, { type: 'chain', chain: [] }],
  [0, { type: 'dry', on: true }],
  [sec(1.5), { type: 'cut', on: false }],
  [sec(3), { type: 'tone' }],
  [sec(4), { type: 'tone' }],
]);
add('lowcut_mute', 5.5, music(len(5.5), 21, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'plate', true, { mix: 1 })] }],
  [sec(0.5), { type: 'lowcut', hz: 150 }],
  [sec(1.5), { type: 'lowcut', hz: 300 }],
  [sec(2.0), { type: 'monitor', speaker: false, mute: true }],
  [sec(2.3), { type: 'tone' }],
  [sec(4.4), { type: 'monitor', speaker: false, mute: false }],
  [sec(4.5), { type: 'lowcut', hz: 0 }],
]);
{
  const lag = 400, taps = roomTaps(48, 77, 0.03);
  const src = silenceThen(len(7), 1.6, music(len(7), 16, 0.05));
  add('speaker_aec', 7, src, [
    [0, { type: 'chain', chain: [slot(1, 'plate', true, { mix: 0.6 }), slot(2, 'delay', true, { mix: 0.3, time: 250 })] }],
    [0, { ...AEC0, path: (lag - 128 - 64) / SR * 1000 }],
    [0, { type: 'monitor', speaker: true }],
    [sec(3.5), { ...AEC0, path: (lag - 128 - 64) / SR * 1000, strength: 0.8, suppress: 0.3, tail: 120 }],
    [sec(4.5), { type: 'learn' }],
    [sec(5.2), { type: 'lowcpu', on: true }],
    [sec(6.5), { type: 'monitor', speaker: false }],
  ], { room: { lag, taps }, calls: 'one' });
  add('speaker_measure', 2.5, new Float32Array(len(2.5)), [
    [0, { type: 'chain', chain: [slot(1, 'hall', true)] }],
    [0, { type: 'monitor', speaker: true }],
    [10, { type: 'measure' }],
  ], { room: { lag, taps: roomTaps(48, 78, 0.2) }, calls: 'one' });
}
add('fifo_hall', 3, music(len(3), 17, 0.06), [
  [0, { type: 'chain', chain: [slot(1, 'hall', true, { colour: 1, mod: 1 }), slot(2, 'delay', true, { mix: 0.5 })] }],
], { calls: 'fifo' });

// ---- render ----
function render(sc) {
  const proc = new R.RackProcessor();
  const ev = [];
  let block = 0, micOut = null;
  proc.port.postMessage = (m) => {
    if (m.type === 'meters') ev.push(`meters ${block + 1} ${m.in} ${m.l} ${m.r} ${m.cut === null ? 'x' : m.cut} ${m.live === null ? 'x' : m.live} ${m.learning ? 1 : 0} ${m.measuring ? 1 : 0}`);
    else if (m.type === 'autocut') ev.push(`autocut ${block + 1}`);
    else if (m.type === 'measure') { ev.push(`measure ${block + 1} ${m.mic.length} ${m.burst.length} ${m.starts.join(' ')}`); micOut = Float32Array.from(m.mic); }
  };
  const msgs = [[0, { type: 'lowcpu', on: false }], ...sc.msgs];   // LOWCPU is a module global in the worklet
  const B = sc.blocks, outL = new Float32Array(B * N), outR = new Float32Array(B * N);
  const inBuf = new Float32Array(N);
  const room = sc.room;
  let mi = 0;
  for (block = 0; block < B; block++) {
    while (mi < msgs.length && msgs[mi][0] === block) proc.msg(toWorklet(msgs[mi++][1]));
    for (let i = 0; i < N; i++) {
      const t = block * N + i;
      let acc = 0;
      if (room) for (let k = 0; k < room.taps.length; k++) { const j = t - room.lag - k; if (j >= 0) acc += room.taps[k] * outL[j]; }
      inBuf[i] = sc.src[t] + acc;
    }
    const oL = new Float32Array(N), oR = new Float32Array(N);
    proc.process([[inBuf]], [[oL, oR]]);
    outL.set(oL, block * N); outR.set(oR, block * N);
  }
  const hdr = [`sr ${SR}`, `blocks ${B}`, `calls ${sc.calls}`, room ? `room ${room.lag} ${room.taps.length} ${room.taps.map(String).join(' ')}` : 'room 0 0'];
  fs.writeFileSync(path.join(OUT, sc.name + '.script'), [...hdr, ...msgs.map(([b, d]) => line(b, d))].join('\n') + '\n');
  const w = (suffix, a) => fs.writeFileSync(path.join(OUT, sc.name + suffix), Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  w('.src.f32', sc.src.subarray(0, B * N)); w('.outL.f32', outL); w('.outR.f32', outR);
  fs.writeFileSync(path.join(OUT, sc.name + '.events.txt'), ev.join('\n') + '\n');
  if (micOut) w('.mic.f32', micOut);
  let pk = 0; for (let i = 0; i < outL.length; i++) pk = Math.max(pk, Math.abs(outL[i]), Math.abs(outR[i]));
  return pk;
}

const only = process.env.ONLY ? new Set(process.env.ONLY.split(',')) : null;
const names = [];
for (const sc of S) {
  if (only && !only.has(sc.name)) continue;
  const t0 = Date.now(), pk = render(sc);
  names.push(sc.name);
  console.log(`${sc.name.padEnd(20)} ${sc.blocks} blocks  peak ${pk.toFixed(3)}  ${Date.now() - t0} ms`);
}
if (!only) fs.writeFileSync(path.join(OUT, 'index.txt'), names.join('\n') + '\n');
// which worklet the references came from: the port follows this file, which is still changing
const sha = require('crypto').createHash('sha1').update(fs.readFileSync(path.join(ROOT, 'rack-worklet.js'))).digest('hex');
fs.writeFileSync(path.join(OUT, 'worklet.sha1'), sha + '\n');
console.log('rack-worklet.js sha1 ' + sha);
