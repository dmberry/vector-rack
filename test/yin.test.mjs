// Tests for yin() in tuner.js. Run: node test/yin.test.mjs
import { yin, noteOf } from '../tuner.js';

const SR = 48000, N = 4096;
let fails = 0, passes = 0;
const cents = (a, b) => 1200 * Math.log2(a / b);

// deterministic random numbers (mulberry32) so a failure can be reproduced
function rng(seed) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = rng(12345);

function sine(hz, amp = 0.5) {
  const b = new Float32Array(N), ph = rand() * 2 * Math.PI;
  for (let i = 0; i < N; i++) b[i] = amp * Math.sin(2 * Math.PI * hz * i / SR + ph);
  return b;
}
// sawtooth-like: harmonics at 1/k, up to 16 or a quarter of the sample rate
function saw(hz, amp = 0.4) {
  const b = new Float32Array(N), ph = rand() * 2 * Math.PI, K = Math.min(16, Math.floor(SR / 4 / hz));
  for (let i = 0; i < N; i++) { let s = 0; for (let k = 1; k <= K; k++) s += Math.sin(k * (2 * Math.PI * hz * i / SR + ph)) / k; b[i] = amp * s / 1.7; }
  return b;
}
function noise(amp = 0.3) { const b = new Float32Array(N); for (let i = 0; i < N; i++) b[i] = amp * (rand() * 2 - 1); return b; }

function check(label, ok, detail) {
  if (ok) passes++; else fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(34)} ${detail}`);
}

const STRINGS = { E2: 82.41, A2: 110.0, D3: 146.83, G3: 196.0, B3: 246.94, E4: 329.63 };
const tones = [];
for (const [n, f] of Object.entries(STRINGS)) {
  tones.push([n, f], [n + ' +10c', f * 2 ** (10 / 1200)], [n + ' −10c', f * 2 ** (-10 / 1200)]);
}
for (const [kind, gen] of [['sine', sine], ['saw', saw]]) {
  for (const [n, f] of tones) {
    const r = yin(gen(f), SR, 0.12);
    const err = r.hz ? cents(r.hz, f) : NaN;
    check(`${kind} ${n} (${f.toFixed(2)} Hz)`, r.hz !== null && Math.abs(err) < 1,
      r.hz ? `${r.hz.toFixed(3)} Hz  ${err >= 0 ? '+' : ''}${err.toFixed(3)} c  clarity ${r.clarity.toFixed(3)}` : 'null');
  }
}

// a quiet tone, well above the tuner's gate
{
  const f = 110, r = yin(sine(f, 0.01), SR, 0.12), err = r.hz ? cents(r.hz, f) : NaN;
  check('sine A2 at −46 dBFS', r.hz !== null && Math.abs(err) < 1, r.hz ? `${err.toFixed(3)} c` : 'null');
}

const silent = yin(new Float32Array(N), SR, 0.12);
check('silence', silent.hz === null, `hz ${silent.hz}  clarity ${silent.clarity}`);
for (let i = 0; i < 5; i++) {
  const r = yin(noise(), SR, 0.12);
  check(`white noise #${i + 1}`, r.hz === null, `hz ${r.hz && r.hz.toFixed(2)}  clarity ${r.clarity.toFixed(3)}`);
}

// note naming against A4 = 440 and a moved reference
const a = noteOf(82.41), b = noteOf(440 * 2 ** (10 / 1200)), c = noteOf(432, 432), d = noteOf(261.63);
check('noteOf E2', a.name === 'E' && a.octave === 2 && Math.abs(a.cents) < 0.1, `${a.name}${a.octave} ${a.cents.toFixed(2)} c`);
check('noteOf A4 +10c', b.name === 'A' && b.octave === 4 && Math.abs(b.cents - 10) < 1e-6, `${b.name}${b.octave} ${b.cents.toFixed(2)} c`);
check('noteOf 432 with A4 = 432', c.name === 'A' && c.octave === 4 && Math.abs(c.cents) < 1e-6, `${c.name}${c.octave} ${c.cents.toFixed(2)} c`);
check('noteOf C4', d.name === 'C' && d.octave === 4, `${d.name}${d.octave} ${d.cents.toFixed(2)} c`);

// time per call, the cost of one animation frame
const t0 = performance.now(), sig = saw(82.41);
for (let i = 0; i < 50; i++) yin(sig, SR, 0.12);
console.log(`\n${passes} passed, ${fails} failed · yin on E2 (worst case): ${((performance.now() - t0) / 50).toFixed(2)} ms per call`);
process.exit(fails ? 1 : 0);
