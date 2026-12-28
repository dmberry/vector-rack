// Vector Rack: all of the rack's audio, in one AudioWorklet.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
// The mic comes in, goes through the echo canceller and the effect chain, and goes out to the
// speaker or headphones, all inside process(), one 128-sample block at a time. Nothing here
// buffers more than that block, so the rack adds no latency of its own.
//
// The reverb, plate, hall and delay are Abliterator's (backend/abliterator/postfx.py), written
// again sample by sample. Every effect and colour matches Abliterator to rounding
// (test/dsp.test.mjs), with one difference: Abliterator holds pre-delays and delay times to at
// least 5 ms (its CHUNK); here they are exact.
//
// The echo canceller is a partitioned-block frequency-domain adaptive filter (the multidelay
// filter of Soo and Pang 1990, with one partition constrained per block as Speex does). Its block
// is the render quantum, so it adds no delay. Its reference is what this processor writes to the
// output, delayed by the measured round trip less one block.

const SR0 = 48000;
const N = 128;
const flush = (v) => (v + 1e-18) - 1e-18;          // values under about 1e-34 become 0, so tails end in zeros

class Ring {
  constructor(size) { let n = 2; while (n < size) n <<= 1; this.b = new Float64Array(n); this.m = n - 1; this.w = 0; }
  past(d) { return this.b[(this.w - d) & this.m]; }   // written d samples before the next write
  cubic(d) {                                           // fractional d, four-point Catmull-Rom
    const pos = this.w - d, i0 = Math.floor(pos), f = pos - i0, b = this.b, m = this.m;
    const xm1 = b[(i0 - 1) & m], x0 = b[i0 & m], x1 = b[(i0 + 1) & m], x2 = b[(i0 + 2) & m];
    const c1 = 0.5 * (x1 - xm1), c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2, c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    return x0 + f * (c1 + f * (c2 + f * c3));
  }
  frac(d) {                                            // fractional d, linear (Low CPU)
    const pos = this.w - d, i0 = Math.floor(pos), f = pos - i0, a = this.b[i0 & this.m];
    return a + (this.b[(i0 + 1) & this.m] - a) * f;
  }
  write(v) { this.b[this.w] = v; this.w = (this.w + 1) & this.m; }
  clear() { this.b.fill(0); }
}

const onepole = (hz, fs) => 1 - Math.exp(-2 * Math.PI * Math.min(hz, fs / 2 - 1) / fs);
const dampHz = (d) => 20000 * Math.pow(1.5 / 20, d);          // 0: 20 kHz, 1: 1.5 kHz
const shelf = (hf, len, decay, fs) => Math.pow(10, -3 * len * (1 / hf - 1) / (decay * fs));

const U64 = (1n << 64n) - 1n;
function hrand(key) {                                          // a uniform value in [-1, 1) for a uint64 key: splitmix64's finaliser, as Abliterator's _rand
  let z = (key * 0x9E3779B97F4A7C15n) & U64;
  z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & U64;
  z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & U64;
  z ^= z >> 31n;
  return Number(z >> 11n) * 2 ** -52 - 1;
}

class Wander {                                                 // a new random value every seg samples, joined by raised cosines; row is Abliterator's key row (row << 40)
  constructor(seg, row) { this.seg = seg; this.key = BigInt(row) << 40n; this.k = -2; this.r0 = 0; this.r1 = 0; }   // -2: the first call draws both ends
  at(t) {
    const k = Math.floor(t / this.seg);
    if (k !== this.k) {
      this.r0 = k === this.k + 1 ? this.r1 : hrand(this.key + BigInt(k));
      this.r1 = hrand(this.key + BigInt(k + 1));
      this.k = k;
    }
    const f = (t - k * this.seg) / this.seg;
    return this.r0 + (this.r1 - this.r0) * (0.5 - 0.5 * Math.cos(Math.PI * f));   // raised cosine, as Abliterator's _wander
  }
}

// The 1970s band limit: elliptic, order 7, 0.2 dB ripple to 10 kHz, 70 dB down (scipy ellip at 48 kHz, as Abliterator's BAND)
const BB = [0.010797616413563258, 0.032582076230313485, 0.0652861055511096, 0.08848436957497463, 0.08848436957497463, 0.06528610555110961, 0.032582076230313485, 0.010797616413563256];
const BA = [1.0, -2.5101985375387024, 4.362113751471106, -4.8369002756017245, 3.9162477405270897, -2.18695549749388, 0.8019533579933469, -0.15196020381731343];
class Band {
  constructor() { this.z = new Float64Array(7); }
  tick(x) {
    const z = this.z, y = BB[0] * x + z[0];
    for (let i = 0; i < 6; i++) z[i] = BB[i + 1] * x - BA[i + 1] * y + z[i + 1];
    z[6] = BB[7] * x - BA[7] * y;
    return flush(y);
  }
}

// colour: [tank rate divisor, high-frequency T60 as a fraction of Decay (0: no shelf), shelf crossover Hz, wander share, flutter share]
const COLOURS = [[1, 0, 0, 0, 0], [1, 0.55, 4500, 0.4, 0.04], [2, 0.7, 3500, 0.5, 0.07]];
const FLUTTER_HZ = 31;
const LOWCPU = { on: false };                                  // linear reads of the modulated delays, and the canceller's tail held to 40 ms

// params that glide (lin), glide in ratios (log), or fade the wet out and back when they change (jump)
const MOTION = {
  reverb: { lin: ['damp', 'mix'], log: ['size'], jump: ['predelay'] },
  plate: { lin: ['damp', 'mod', 'mix'], log: ['decay'], jump: ['size', 'predelay', 'colour'] },
  hall: { lin: ['damp', 'mod', 'mix'], log: ['size'], jump: ['predelay', 'colour'] },
  delay: { lin: ['feedback', 'damp', 'mix'], log: [], jump: ['time', 'pingpong'] },
};

class FX {
  constructor(sr) { this.sr = sr; this.p = null; this.t = null; this.n = 0; this.wL = new Float64Array(N); this.wR = new Float64Array(N); this.d = 1; }
  setNow(p) { this.p = { ...p }; this.t = null; this.changed(); }
  setTarget(p) {
    if (!this.p) return this.setNow(p);
    const m = MOTION[this.kind], soft = new Set([...m.lin, ...m.log]);
    const next = { ...this.p };
    for (const k in p) if (!soft.has(k)) next[k] = p[k];
    this.p = next;
    this.t = { ...p };
    this.changed();
  }
  glide() {                                                   // one block's step toward the target (30 ms one-pole)
    if (!this.t) return;
    const m = MOTION[this.kind], a = 1 - Math.exp(-N / (0.03 * this.sr));
    let done = true;
    for (const k of m.lin) { const c = this.p[k], t = this.t[k]; if (c === t) continue; let v = c + (t - c) * a; if (Math.abs(t - v) < 1e-4 * Math.max(1, Math.abs(t))) v = t; else done = false; this.p[k] = v; }
    for (const k of m.log) { const c = this.p[k], t = this.t[k]; if (c === t) continue; let v = Math.exp(Math.log(c) + (Math.log(t) - Math.log(c)) * a); if (Math.abs(t - v) < 1e-4 * Math.max(1, Math.abs(t))) v = t; else done = false; this.p[k] = v; }
    this.changed();
    if (done) this.t = null;
  }
  changed() {}
  clear() {}
}

class Reverb extends FX {
  static LENS = [1693, 1931, 2203, 2477, 2789, 3109, 3457, 3833];
  static DIFF = [347, 467, 593, 751];
  constructor(sr) {
    super(sr); this.kind = 'reverb';
    const s = sr / SR0;
    this.L = Reverb.LENS.map((l) => Math.round(l * s));
    this.Dl = Reverb.DIFF.map((l) => Math.round(l * s));
    this.lines = this.L.map(() => new Ring(8192));
    this.z = new Float64Array(8);
    this.dx = this.Dl.map(() => new Ring(1024));
    this.dy = this.Dl.map(() => new Ring(1024));
    this.pre = new Ring(Math.ceil(0.25 * sr) + N);
    this.o = new Float64Array(8);
  }
  clear() { for (const r of [...this.lines, ...this.dx, ...this.dy, this.pre]) r.clear(); this.z.fill(0); }
  front(m) {                                                  // the pre-delay and the four allpass diffusers
    this.pre.write(m);
    let v = this.pre.past(this.pd + 1);
    for (let i = 0; i < 4; i++) {
      const dl = this.Dl[i], xp = this.dx[i].past(dl), yp = this.dy[i].past(dl);
      const y = -0.6 * v + xp + 0.6 * yp;
      this.dx[i].write(v); this.dy[i].write(flush(y));
      v = y;
    }
    return v;
  }
  changed() {
    const p = this.p;
    this.pd = Math.floor(p.predelay / 1000 * this.sr);
    this.g = this.L.map((l) => Math.pow(10, -3 * l / (this.sr * p.size)));
    this.a = onepole(dampHz(p.damp), this.sr);
  }
  process(xL, xR, n) {
    const { L, lines, z, g, a, o } = this, mix = this.p.mix;
    for (let i = 0; i < n; i++) {
      const inj = this.front((xL[i] + xR[i]) * 0.5) * 0.35;
      let sum = 0;
      for (let j = 0; j < 8; j++) { o[j] = lines[j].past(L[j]); sum += o[j]; }
      const h = 0.25 * sum;
      for (let j = 0; j < 8; j++) {
        z[j] = a * ((o[j] - h + inj) * g[j]) + (1 - a) * z[j];
        lines[j].write(flush(z[j]));
      }
      this.wL[i] = (o[0] + o[2] + o[4] + o[6]) * 0.5 * mix * 1.4;
      this.wR[i] = -(o[1] + o[3] + o[5] + o[7]) * 0.5 * mix * 1.4;
    }
    this.d = 1 - mix;
    this.n += n;
  }
}

class Hall extends Reverb {
  static LENS = [2129, 2417, 2767, 3109, 3491, 3889, 4327, 4793];
  static RATES = [0.89, 1.37, 3.97, 1.06, 2.71, 1.73, 3.13, 2.29];
  static DEPTH = [1.7, 1.2, 0.6, 1.5, 0.8, 1.3, 0.7, 1.0];
  constructor(sr) {
    super(sr); this.kind = 'hall';
    this.lines = Hall.LENS.map(() => new Ring(8192));
    this.zs = new Float64Array(8);
    this.down = 1; this.dn = new Band(); this.uL = new Band(); this.uR = new Band();
    this.wet = [0, 0];
    this.tables(1);
  }
  clear() { super.clear(); this.zs.fill(0); this.dn = new Band(); this.uL = new Band(); this.uR = new Band(); }
  tables(down) {
    const fs = this.sr / down, s = this.sr / SR0;
    this.down = down;
    const even = (x) => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));   // half to even, as numpy
    this.base = Hall.LENS.map((l) => down === 1 ? Math.round(l * s) : even(l * s / down));
    this.depth = Hall.DEPTH.map((d) => d / 1000 * this.sr / down);
    this.sw = Hall.RATES.map((r, j) => new Wander(Math.round(fs / r), j));
    this.fw = Hall.RATES.map((r, j) => new Wander(Math.round(fs / (FLUTTER_HZ * (1 + 0.11 * j))), j + 8));
  }
  changed() {
    const p = this.p, c = COLOURS[Math.max(0, Math.min(2, Math.round(p.colour)))];
    if (c[0] !== this.down) { this.clear(); this.tables(c[0]); }
    this.c = c;
    const fs = this.sr / c[0];
    this.pd = Math.floor(p.predelay / 1000 * this.sr);
    this.g = this.base.map((l) => Math.pow(10, -3 * l / (fs * p.size)));
    this.a = onepole(dampHz(p.damp), fs);
    if (c[1]) { this.cx = onepole(c[2], fs); this.sh = this.base.map((l) => shelf(c[1], l, p.size, fs)); }
  }
  tank(inj, t) {
    const { base, depth, lines, z, zs, g, a, o, c } = this, mod = this.p.mod;
    let sum = 0;
    for (let j = 0; j < 8; j++) {
      let sw = this.sw[j].at(t) * depth[j];
      if (c[4]) sw += c[4] * this.fw[j].at(t) * depth[j];
      o[j] = LOWCPU.on ? lines[j].frac(base[j] + mod * sw) : lines[j].cubic(base[j] + mod * sw);
      sum += o[j];
    }
    const h = 0.25 * sum;
    for (let j = 0; j < 8; j++) {
      z[j] = a * ((o[j] - h + inj) * g[j]) + (1 - a) * z[j];
      let y = z[j];
      if (c[1]) { zs[j] = this.cx * y + (1 - this.cx) * zs[j]; y = zs[j] + this.sh[j] * (y - zs[j]); }
      lines[j].write(flush(y));
    }
    this.wet[0] = (o[0] + o[2] + o[4] + o[6]) * 0.5;
    this.wet[1] = -(o[1] + o[3] + o[5] + o[7]) * 0.5;
  }
  process(xL, xR, n) {
    const mix = this.p.mix, k = mix * 1.4;
    for (let i = 0; i < n; i++) {
      const t = this.n + i;
      const inj = this.front((xL[i] + xR[i]) * 0.5) * 0.35;
      if (this.down === 1) {
        this.tank(inj, t);
        this.wL[i] = this.wet[0] * k; this.wR[i] = this.wet[1] * k;
      } else {
        const v = this.dn.tick(inj);
        let uL = 0, uR = 0;
        if ((t & 1) === 0) { this.tank(v, t >> 1); uL = 2 * this.wet[0]; uR = 2 * this.wet[1]; }
        this.wL[i] = this.uL.tick(uL) * k; this.wR[i] = this.uR.tick(uR) * k;
      }
    }
    this.d = 1 - mix;
    this.n += n;
  }
}

class Plate extends FX {
  static R = SR0 / 29761;
  static IN = [[142, 0.75], [107, 0.75], [379, 0.625], [277, 0.625]];
  static AP1 = [672, 908]; static D1 = [4453, 4217]; static AP2 = [1800, 2656]; static D2 = [3720, 3163];
  // output taps: [half, element (0 d1, 1 ap2, 2 d2), paper offset, sign]
  static TL = [[1, 0, 266, 1], [1, 0, 2974, 1], [1, 1, 1913, -1], [1, 2, 1996, 1], [0, 0, 1990, -1], [0, 1, 187, -1], [0, 2, 1066, -1]];
  static TR = [[0, 0, 353, 1], [0, 0, 3627, 1], [0, 1, 1228, -1], [0, 2, 2673, 1], [1, 0, 2111, -1], [1, 1, 335, -1], [1, 2, 121, -1]];
  static EXC = 26; static RATE = 1; static WANDER_HZ = [1.3, 1.7]; static WET = 0.6;
  constructor(sr) {
    super(sr); this.kind = 'plate';
    const R = Plate.R * sr / SR0, room = (l) => Math.ceil(l * R * 2 + Plate.EXC * sr / SR0) + 8;
    this.pre = new Ring(Math.ceil(0.2 * sr) + N);
    this.ins = Plate.IN.map(([l]) => new Ring(Math.round(l * R) + 8));
    this.ap1 = Plate.AP1.map((l) => new Ring(room(l)));
    this.d1 = Plate.D1.map((l) => new Ring(room(l)));
    this.ap2 = Plate.AP2.map((l) => new Ring(room(l)));
    this.d2 = Plate.D2.map((l) => new Ring(room(l)));
    this.zb = 0; this.zd = [0, 0]; this.zs = [0, 0];
    this.down = 1; this.dn = new Band(); this.uL = new Band(); this.uR = new Band();
    this.key = '';
    this.wet = [0, 0];
    this.lines = [[this.d1[0], this.ap2[0], this.d2[0]], [this.d1[1], this.ap2[1], this.d2[1]]];
    this.cross = [0, 0];
  }
  clear() {
    for (const r of [this.pre, ...this.ins, ...this.ap1, ...this.d1, ...this.ap2, ...this.d2]) r.clear();
    this.zb = 0; this.zd = [0, 0]; this.zs = [0, 0];
    this.dn = new Band(); this.uL = new Band(); this.uR = new Band();
  }
  changed() {
    const p = this.p, ci = Math.max(0, Math.min(2, Math.round(p.colour))), c = COLOURS[ci];
    if (c[0] !== this.down) { this.clear(); this.down = c[0]; }
    this.c = c;
    const down = c[0], fs = this.sr / down, R = Plate.R * this.sr / SR0;
    const key = `${p.size}|${ci}`;
    if (key !== this.key) {                                    // lengths and taps: on a size or colour change (both fade)
      const sc = R * p.size / down;
      this.ind = Plate.IN.map(([l]) => Math.round(l * R / down));
      this.gin = Plate.IN.map(([, g]) => g);
      this.L = { ap1: Plate.AP1.map((l) => Math.round(l * sc)), d1: Plate.D1.map((l) => Math.round(l * sc)), ap2: Plate.AP2.map((l) => Math.round(l * sc)), d2: Plate.D2.map((l) => Math.round(l * sc)) };
      this.taps = [Plate.TL, Plate.TR].map((t) => t.map(([h, e, o, s]) => [h, e, Math.round(o * sc), s]));
      this.segs = [...Plate.WANDER_HZ.map((r, h) => new Wander(Math.round(fs / r), 2 + h)), new Wander(Math.round(fs / FLUTTER_HZ), 4), new Wander(Math.round(fs / (FLUTTER_HZ * 1.23)), 5)];
      this.key = key;
    }
    const L = this.L, total = [L.ap1, L.d1, L.ap2, L.d2].reduce((s, v) => s + v[0] + v[1], 0);
    this.gain = Math.pow(10, -3 * (total / 4) / (p.decay * fs));
    this.g2 = Math.min(0.5, Math.max(0.25, this.gain + 0.15));
    this.pd = Math.floor(p.predelay / 1000 * this.sr);
    this.bw = onepole(dampHz(0.5 * p.damp), this.sr);
    this.a = onepole(dampHz(p.damp), fs);
    if (c[1]) { this.cx = onepole(c[2], fs); this.sh = [0, 1].map((h) => shelf(c[1], L.ap1[h] + L.d1[h] + L.ap2[h] + L.d2[h], p.decay, fs)); }
  }
  tank(v, t) {
    const { L, c } = this, fs = this.sr / this.down;
    for (let i = 0; i < 4; i++) {                               // input diffusion
      const r = this.ins[i], d = this.ind[i], g = this.gin[i], sd = r.past(d), s = flush(v - g * sd);
      r.write(s); v = g * s + sd;
    }
    const lines = this.lines, tl = this.taps[0], tr = this.taps[1];
    let wl = 0, wr = 0;                                         // output taps, read before this sample's writes
    for (let i = 0; i < 7; i++) { const t = tl[i]; wl += t[3] * lines[t[0]][t[1]].past(t[2]); }
    for (let i = 0; i < 7; i++) { const t = tr[i]; wr += t[3] * lines[t[0]][t[1]].past(t[2]); }
    const gain = this.gain, g1 = 0.7, g2 = this.g2, a = this.a, cross = this.cross;
    cross[0] = this.d2[1].past(L.d2[1]) * gain; cross[1] = this.d2[0].past(L.d2[0]) * gain;
    const ph = 2 * Math.PI * Plate.RATE * t / fs, exc = this.p.mod * Plate.EXC * (this.sr / SR0) / this.down;
    for (let h = 0; h < 2; h++) {
      let lfo = h === 0 ? Math.sin(ph) : Math.cos(ph);
      if (c[3] || c[4]) lfo = (1 - c[3]) * lfo + c[3] * this.segs[h].at(t) + c[4] * this.segs[2 + h].at(t);
      let u = flush(v + cross[h]);
      let sd = LOWCPU.on ? this.ap1[h].frac(L.ap1[h] + exc * lfo) : this.ap1[h].cubic(L.ap1[h] + exc * lfo);
      let s = flush(u + g1 * sd);                              // decay diffusion 1, with the paper's sign
      this.ap1[h].write(s);
      u = sd - g1 * s;
      let y = this.d1[h].past(L.d1[h]);
      this.d1[h].write(flush(u));
      this.zd[h] = a * y + (1 - a) * this.zd[h]; y = this.zd[h];
      if (c[1]) { this.zs[h] = this.cx * y + (1 - this.cx) * this.zs[h]; y = this.zs[h] + this.sh[h] * (y - this.zs[h]); }
      y *= gain;
      sd = this.ap2[h].past(L.ap2[h]);
      s = flush(y - g2 * sd);
      this.ap2[h].write(s);
      this.d2[h].write(g2 * s + sd);
    }
    this.wet[0] = wl * Plate.WET; this.wet[1] = wr * Plate.WET;
  }
  process(xL, xR, n) {
    const mix = this.p.mix;
    for (let i = 0; i < n; i++) {
      const t = this.n + i;
      this.pre.write((xL[i] + xR[i]) * 0.5);
      let v = this.pre.past(this.pd + 1);
      this.zb = this.bw * v + (1 - this.bw) * this.zb; v = this.zb;
      if (this.down === 1) {
        this.tank(v, t);
        this.wL[i] = this.wet[0] * mix; this.wR[i] = this.wet[1] * mix;
      } else {
        const vd = this.dn.tick(v);
        let uL = 0, uR = 0;
        if ((t & 1) === 0) { this.tank(vd, t >> 1); uL = 2 * this.wet[0]; uR = 2 * this.wet[1]; }
        this.wL[i] = this.uL.tick(uL) * mix; this.wR[i] = this.uR.tick(uR) * mix;
      }
    }
    this.d = 1 - mix;
    this.n += n;
  }
}

class Delay extends FX {
  constructor(sr) {
    super(sr); this.kind = 'delay';
    this.lL = new Ring(Math.ceil(2 * sr) + N); this.lR = new Ring(Math.ceil(2 * sr) + N);
    this.zL = 0; this.zR = 0;
  }
  clear() { this.lL.clear(); this.lR.clear(); this.zL = 0; this.zR = 0; }
  changed() { this.dl = Math.max(1, Math.floor(this.p.time / 1000 * this.sr)); this.a = onepole(dampHz(this.p.damp), this.sr); }
  process(xL, xR, n) {
    const { dl, a } = this, fb = this.p.feedback, m = this.p.mix, pp = this.p.pingpong >= 0.5;
    for (let i = 0; i < n; i++) {
      const pL = this.lL.past(dl), pR = this.lR.past(dl);
      this.zL = a * (pL * fb) + (1 - a) * this.zL;
      this.zR = a * (pR * fb) + (1 - a) * this.zR;
      if (pp) { this.lL.write(flush((xL[i] + xR[i]) * 0.5 + this.zR)); this.lR.write(flush(this.zL)); }   // the input enters left; the repeats cross
      else { this.lL.write(flush(xL[i] + this.zL)); this.lR.write(flush(xR[i] + this.zR)); }
      this.wL[i] = pL * m; this.wR[i] = pR * m;
    }
    this.d = 1 - 0.5 * m;
    this.n += n;
  }
}

const KINDS = { reverb: Reverb, plate: Plate, hall: Hall, delay: Delay };

class Slot {                                                   // an effect in the chain, with its bypass crossfade and its fade for jumps
  constructor(id, type, sr) {
    this.id = id; this.type = type; this.sr = sr; this.fx = new KINDS[type](sr);
    this.on = false; this.act = 0; this.fade = 1; this.fdir = 0; this.pend = null;
    this.step = 1 / (0.02 * sr);                               // 20 ms ramps
  }
  set(p, on) {
    if (!this.fx.p) { this.fx.setNow(p); }
    else {
      const jumps = MOTION[this.type].jump.filter((k) => p[k] !== (this.pend || this.fx.p)[k]);
      if (jumps.length && this.act > 0) { this.pend = { ...p }; this.fdir = -1; }
      else if (jumps.length) { this.fx.setNow(p); }
      else if (this.pend) { this.pend = { ...p }; }
      else this.fx.setTarget(p);
    }
    if (on && !this.on && this.act === 0) { this.fx.clear(); }
    this.on = on;
  }
  process(xL, xR, yL, yR, D, n) {
    if (!this.on && this.act === 0) { yL.set(xL.subarray(0, n)); yR.set(xR.subarray(0, n)); return; }
    this.fx.glide();
    this.fx.process(xL, xR, n);
    const { wL, wR } = this.fx, dd = 1 - this.fx.d, tgt = this.on ? 1 : 0, st = this.step;
    for (let i = 0; i < n; i++) {
      if (this.act !== tgt) this.act = tgt > this.act ? Math.min(1, this.act + st) : Math.max(0, this.act - st);
      if (this.fdir) {
        this.fade += this.fdir * st;
        if (this.fade <= 0) { this.fade = 0; if (this.pend) { this.fx.setNow(this.pend); this.fx.clear(); this.pend = null; } this.fdir = 1; }
        else if (this.fade >= 1) { this.fade = 1; this.fdir = 0; }
      }
      const k = 1 - this.act * dd, w = this.act * this.fade;
      yL[i] = xL[i] * k + w * wL[i];
      yR[i] = xR[i] * k + w * wR[i];
      D[i] *= k;
    }
  }
}

// ---- echo canceller ----

function makeFFT(n) {
  const bits = Math.log2(n), rev = new Uint32Array(n), cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  return function fft(re, im, inv) {
    for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) for (let j = 0; j < half; j++) {
        const k = j * step, wr = cos[k], wi = inv ? sin[k] : -sin[k], a = i + j, b = a + half;
        const tr = wr * re[b] - wi * im[b], ti = wr * im[b] + wi * re[b];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
    if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  };
}

class AEC {
  constructor(sr) {
    this.sr = sr; this.M = 2 * N; this.fft = makeFFT(this.M);
    this.ref = new Ring(1 << 16);                              // what was sent to the output, 1.36 s at 48 kHz
    this.xt = new Float64Array(this.M);                         // the last two blocks of the delayed reference
    this.tr = new Float64Array(this.M); this.ti = new Float64Array(this.M);
    this.er = new Float64Array(this.M); this.ei = new Float64Array(this.M);
    this.Pxx = new Float64Array(this.M);
    this.strength = 0.5; this.suppress = 0.6; this.D = 0;
    this.Py = 0; this.Pe = 0; this.Pm = 0; this.Po = 0; this.g = 1;
    this.c = 0; this.peak = 0; this.peakAt = 0; this.cyc = { v: 0, at: 0 };
    this.learn = 0;
    this.setTail(80);
  }
  setTail(ms) {
    const P = Math.max(1, Math.ceil(ms / 1000 * this.sr / N));
    if (P === this.P) return;
    this.P = P;
    const mk = () => Array.from({ length: P }, () => new Float64Array(this.M));
    this.Xr = mk(); this.Xi = mk(); this.Wr = mk(); this.Wi = mk();
    this.c = 0;
  }
  reset() { for (const a of [...this.Wr, ...this.Wi, ...this.Xr, ...this.Xi]) a.fill(0); this.Pxx.fill(0); this.Py = this.Pe = 0; this.peak = 0; this.cyc = { v: 0, at: 0 }; }
  push(v) { this.ref.write(v); }
  process(m, out, n) {
    const { M, P, fft, xt, tr, ti, er, ei, Pxx } = this;
    // the delayed reference for this block: r[t] = o[t - N - D], all of it already sent
    for (let i = 0; i < N; i++) xt[i] = xt[i + N];
    for (let i = 0; i < N; i++) xt[N + i] = i < n ? this.ref.past(N + this.D - i) : 0;
    // its spectrum becomes partition 0; the older ones shift down
    const r0 = this.Xr.pop(), i0 = this.Xi.pop();
    for (let k = 0; k < M; k++) { r0[k] = xt[k]; i0[k] = 0; }
    fft(r0, i0, false);
    this.Xr.unshift(r0); this.Xi.unshift(i0);
    let xe = 0;
    for (let k = 0; k < M; k++) { const p = r0[k] * r0[k] + i0[k] * i0[k]; Pxx[k] = 0.85 * Pxx[k] + 0.15 * p; xe += p; }
    // the echo estimate
    tr.fill(0); ti.fill(0);
    for (let p = 0; p < P; p++) {
      const Xr = this.Xr[p], Xi = this.Xi[p], Wr = this.Wr[p], Wi = this.Wi[p];
      for (let k = 0; k < M; k++) { tr[k] += Wr[k] * Xr[k] - Wi[k] * Xi[k]; ti[k] += Wr[k] * Xi[k] + Wi[k] * Xr[k]; }
    }
    fft(tr, ti, true);
    let py = 0, pe = 0, pm = 0;
    er.fill(0); ei.fill(0);
    for (let i = 0; i < n; i++) {
      const y = tr[N + i], e = m[i] - y;
      out[i] = e; er[N + i] = e;
      py += y * y; pe += e * e; pm += m[i] * m[i];
    }
    this.Py = 0.8 * this.Py + 0.2 * py; this.Pe = 0.8 * this.Pe + 0.2 * pe;
    // adaptation: full rate while learning, otherwise slowed while the mic holds more than the echo (someone playing)
    const dt = this.learn > 0 ? 1 : Math.max(0.02, this.Py / (this.Py + this.Pe + 1e-12));
    const mu = 0.7 * this.strength * dt;
    if (xe > 1e-6 && mu > 0) {
      fft(er, ei, false);
      const delta = 1e-4 * M;
      for (let p = 0; p < P; p++) {
        const Xr = this.Xr[p], Xi = this.Xi[p], Wr = this.Wr[p], Wi = this.Wi[p];
        for (let k = 0; k < M; k++) {
          const g = mu / (P * Pxx[k] + delta);
          Wr[k] += g * (Xr[k] * er[k] + Xi[k] * ei[k]);       // conj(X) E
          Wi[k] += g * (Xr[k] * ei[k] - Xi[k] * er[k]);
        }
      }
      // constrain one partition a block to a causal filter of N taps, and watch where its largest tap is
      const c = this.c, Wr = this.Wr[c], Wi = this.Wi[c];
      fft(Wr, Wi, true);
      for (let i = 0; i < N; i++) { const a = Math.abs(Wr[i]); if (a > this.cyc.v) this.cyc = { v: a, at: c * N + i }; }
      for (let i = N; i < M; i++) { Wr[i] = 0; } Wi.fill(0);
      fft(Wr, Wi, false);
      this.c = (c + 1) % P;
      if (this.c === 0) { this.peak = this.cyc.v; this.peakAt = this.cyc.at; this.cyc = { v: 0, at: 0 }; }
    }
    if (this.learn > 0) this.learn -= n;
    // residual suppression: one gain for the block, low while the error is mostly echo
    const tg = 1 / (1 + this.suppress * this.Py / (this.Pe + 1e-12));
    let po = 0;
    for (let i = 0; i < n; i++) { this.g += (Math.max(0.03, tg) - this.g) * (tg < this.g ? 0.05 : 0.01); out[i] *= this.g; po += out[i] * out[i]; }
    this.Pm = 0.9 * this.Pm + 0.1 * pm; this.Po = 0.9 * this.Po + 0.1 * po;
  }
}

// ---- the processor ----

const isWorklet = typeof registerProcessor === 'function';
const Base = isWorklet ? AudioWorkletProcessor : class { constructor() { this.port = { postMessage() {}, onmessage: null }; } };

class RackProcessor extends Base {
  constructor() {
    super();
    this.sr = typeof sampleRate === 'number' ? sampleRate : SR0;
    this.slots = [];
    this.aec = new AEC(this.sr);
    this.inGain = Math.pow(10, 18 / 20);
    this.engine = 'rack'; this.aecOn = true; this.speaker = false; this.dry = false; this.mute = false;
    this.lc = { tgt: 0, cur: 0, b0: 1, b1: 0, b2: 0, a1: 0, a2: 0, z1: 0, z2: 0 };   // low cut: 0 is off
    this.a = [0, 1, 2, 3].map(() => new Float64Array(N));
    this.e = new Float64Array(N); this.D = new Float64Array(N);
    this.lim = 1; this.rel = 1 - Math.exp(-1 / (0.15 * this.sr));
    this.blocks = 0; this.mx = { in: 0, l: 0, r: 0 };
    this.meas = null;
    this.noise = 12345;
    this.port.onmessage = (ev) => this.msg(ev.data);
  }
  msg(d) {
    if (d.type === 'chain') {
      const by = new Map(this.slots.map((s) => [s.id, s]));
      this.slots = d.chain.map((c) => { const s = by.get(c.id) || new Slot(c.id, c.type, this.sr); s.set(c.params, c.on); return s; });
    } else if (d.type === 'aec') {
      this.engine = d.engine; this.aecOn = d.on;
      this.aec.strength = d.strength; this.aec.suppress = d.suppress; this.tail = d.tail; this.aec.setTail(LOWCPU.on ? Math.min(40, d.tail) : d.tail);
      const D = Math.max(0, Math.round(d.path / 1000 * this.sr));
      if (D !== this.aec.D) { this.aec.D = D; this.aec.reset(); this.aec.learn = Math.round(1.5 * this.sr); }
    } else if (d.type === 'monitor') {
      const was = this.speaker; this.speaker = d.speaker; this.mute = !!d.mute;
      if (this.speaker && !was) this.aec.learn = Math.round(1.5 * this.sr);
    } else if (d.type === 'dry') this.dry = d.on;
    else if (d.type === 'bypass') this.bypass = d.on;
    else if (d.type === 'lowcpu') { LOWCPU.on = d.on; if (this.tail) this.aec.setTail(d.on ? Math.min(40, this.tail) : this.tail); }
    else if (d.type === 'cut') { this.cut = d.on; if (!d.on) this.hot = 0; }
    else if (d.type === 'learn') { this.aec.reset(); this.aec.learn = Math.round(1.5 * this.sr); }
    else if (d.type === 'measure') this.startMeasure();
    else if (d.type === 'gain') this.inGain = Math.pow(10, d.in / 20);
    else if (d.type === 'tone') this.tone = Math.round(2 * this.sr);
    else if (d.type === 'lowcut') this.lc.tgt = d.hz > 0 ? Math.min(300, Math.max(20, d.hz)) : 0;
  }
  // low cut: a 12 dB/octave Butterworth high-pass on the mic, after the canceller and before the chain.
  // The cutoff glides a quarter of the way to its target each block; turned off, it glides to 20 Hz, where the
  // filter is close to transparent, and then drops out.
  lowcut(x, n) {
    const f = this.lc, aim = f.tgt > 0 ? f.tgt : 20;
    if (f.cur === 0) { if (f.tgt === 0) return; f.cur = 20; f.z1 = 0; f.z2 = 0; f.set = 0; }
    if (f.cur !== aim) {
      f.cur = Math.abs(aim - f.cur) < 0.01 ? aim : f.cur + (aim - f.cur) * 0.25;
      if (f.tgt === 0 && f.cur === 20) { f.cur = 0; return; }
    }
    if (f.set !== f.cur) {
      const w = 2 * Math.PI * f.cur / this.sr, c = Math.cos(w), al = Math.sin(w) * 0.7071067811865476, a0 = 1 + al;
      f.b0 = (1 + c) / 2 / a0; f.b1 = -(1 + c) / a0; f.b2 = f.b0; f.a1 = -2 * c / a0; f.a2 = (1 - al) / a0; f.set = f.cur;
    }
    let z1 = f.z1, z2 = f.z2;
    for (let i = 0; i < n; i++) { const v = x[i], y = f.b0 * v + z1; z1 = f.b1 * v - f.a1 * y + z2; z2 = f.b2 * v - f.a2 * y; x[i] = y; }
    f.z1 = z1; f.z2 = z2;
  }
  startMeasure() {                                             // three chirps, 0.4 s apart; the mic is recorded for 1.4 s
    const sr = this.sr, len = Math.round(0.01 * sr), burst = new Float32Array(len);
    for (let i = 0; i < len; i++) { const t = i / sr, f0 = 1000, f1 = 8000, T = len / sr; burst[i] = 0.5 * Math.sin(2 * Math.PI * (f0 * t + (f1 - f0) * t * t / (2 * T))) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (len - 1))); }
    const starts = [0, 0.4, 0.8].map((s) => Math.round(s * sr));
    this.meas = { burst, starts, mic: new Float32Array(Math.round(1.4 * sr)), i: 0 };
  }
  rnd() { this.noise = (Math.imul(this.noise, 1664525) + 1013904223) | 0; return this.noise / 2147483648; }
  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0], out = outputs[0], oL = out[0], oR = out[1] || out[0];
    const n = oL.length;
    const m = this.a[0];
    const ig = this.inGain;                                    // +18 dB: the mic arrives without Safari's automatic gain
    for (let i = 0; i < n; i++) m[i] = inp ? inp[i] * ig : 0;
    let pin = 0; for (let i = 0; i < n; i++) pin = Math.max(pin, Math.abs(m[i]));
    // echo canceller, on the speaker only
    const cancel = this.speaker && this.engine === 'rack' && this.aecOn;
    const e = this.e;
    if (cancel) this.aec.process(m, e, n); else e.set(m.subarray(0, n));
    this.lowcut(e, n);
    // the chain (Bypass skips it and passes the mic, or the canceller's output, straight through)
    const xL = this.a[1], xR = this.a[2];
    xL.set(e.subarray(0, n)); xR.set(e.subarray(0, n));
    const D = this.D; D.fill(1);
    let bufs = [xL, xR, this.a[3], this.yR || (this.yR = new Float64Array(N))];
    if (!this.bypass) for (const s of this.slots) {
      s.process(bufs[0], bufs[1], bufs[2], bufs[3], D, n);
      bufs = [bufs[2], bufs[3], bufs[0], bufs[1]];
    }
    const L = bufs[0], R = bufs[1];
    if (!this.dry && !this.bypass) for (let i = 0; i < n; i++) { L[i] -= D[i] * e[i]; R[i] -= D[i] * e[i]; }
    if (this.speaker) for (let i = 0; i < n; i++) { const v = 0.5 * (L[i] + R[i]); L[i] = v; R[i] = v; }   // one speaker signal, one echo path
    // measurement and learning replace the rack's output
    if (this.meas) {
      const ms = this.meas;
      for (let i = 0; i < n; i++) {
        const t = ms.i + i;
        if (t < ms.mic.length) ms.mic[t] = m[i];
        let v = 0;
        for (const s of ms.starts) if (t >= s && t < s + ms.burst.length) v = ms.burst[t - s];
        L[i] = v; R[i] = v;
      }
      ms.i += n;
      if (ms.i >= ms.mic.length) { this.port.postMessage({ type: 'measure', mic: ms.mic, burst: ms.burst, starts: ms.starts, sr: this.sr }); this.meas = null; }
    } else if (cancel && this.aec.learn > 0) {
      for (let i = 0; i < n; i++) { const v = 0.05 * this.rnd(); L[i] = v; R[i] = v; }
    }
    // test tone: 440 Hz at -12 dBFS for 2 s, in place of everything else
    if (this.tone > 0) {
      for (let i = 0; i < n; i++) { const v = 0.25 * Math.sin(2 * Math.PI * 440 * (this.toneT = (this.toneT || 0) + 1) / this.sr); L[i] = v; R[i] = v; }
      this.tone -= n; this.cut = false; this.hot = 0;
    }
    // a sample that is not a finite number (a diverged canceller) silences the block and clears the
    // canceller, its reference, the effects and the limiter, which would otherwise hold it for good
    {
      let bad = false;
      for (let i = 0; i < n; i++) if (!Number.isFinite(L[i]) || !Number.isFinite(R[i])) { bad = true; break; }
      if (bad) {
        L.fill(0, 0, n); R.fill(0, 0, n);
        const a = this.aec; a.reset(); a.ref.clear(); a.xt.fill(0); a.g = 1; a.Pm = a.Po = 0;
        for (const s of this.slots) s.fx.clear();
        this.lc.z1 = 0; this.lc.z2 = 0;
        this.lim = 1; if (this.gw) { this.gw.pk = 0; this.gw.ss = 0; }
      }
    }
    // feedback guard: howl-round is loud and close to a sine, peak over RMS near 1.41, while voice,
    // instruments and reverb tails run above 2. Measured over 16 blocks (43 ms at 48 kHz), long enough
    // that low-frequency sound does not look like a sine. Loud and sine-like for 0.5 s cuts the output.
    this.gw = this.gw || { pk: 0, ss: 0, n: 0 };
    const gw = this.gw;
    for (let i = 0; i < n; i++) { const v = 0.5 * (L[i] + R[i]); gw.ss += v * v; if (Math.abs(v) > gw.pk) gw.pk = Math.abs(v); }
    gw.n += n;
    if (gw.n >= 16 * N) {
      const rms = Math.sqrt(gw.ss / gw.n), hot = gw.pk > 0.5 && rms > 0 && gw.pk / rms < 1.6;
      this.hot = hot ? (this.hot || 0) + gw.n : Math.max(0, (this.hot || 0) - 2 * gw.n);
      gw.pk = 0; gw.ss = 0; gw.n = 0;
    }
    if (!this.cut && this.hot > 0.5 * this.sr) { this.cut = true; this.port.postMessage({ type: 'autocut' }); }
    // Cut fades the output to silence over 5 ms
    // with the output set to none the same fade holds it silent, except for a measurement or the test tone
    const ct = this.cut || (this.mute && !this.meas && !(this.tone > 0)) ? 0 : 1, cs = 1 / (0.005 * this.sr);
    if (this.cg === undefined) this.cg = 1;
    // a safety limiter at -0.45 dBFS: instant attack, 150 ms release
    let pl = 0, pr = 0;
    for (let i = 0; i < n; i++) {
      if (this.cg !== ct) this.cg = ct > this.cg ? Math.min(1, this.cg + cs) : Math.max(0, this.cg - cs);
      const pk = Math.max(Math.abs(L[i]), Math.abs(R[i])), tg = pk > 0.95 ? 0.95 / pk : 1;
      if (tg < this.lim) this.lim = tg; else this.lim += (tg - this.lim) * this.rel;
      const l = L[i] * this.lim * this.cg, r = R[i] * this.lim * this.cg;
      oL[i] = l; if (oR !== oL) oR[i] = r;
      this.aec.push(0.5 * (l + r));
      pl = Math.max(pl, Math.abs(l)); pr = Math.max(pr, Math.abs(r));
    }
    // meters, about 30 times a second
    const mx = this.mx; mx.in = Math.max(mx.in, pin); mx.l = Math.max(mx.l, pl); mx.r = Math.max(mx.r, pr);
    if (++this.blocks % 12 === 0) {
      const a = this.aec, live = cancel && a.peak > 0.05 && a.learn <= 0;
      this.port.postMessage({
        type: 'meters', in: mx.in, l: mx.l, r: mx.r,
        cut: cancel ? 10 * Math.log10((a.Pm + 1e-12) / (a.Po + 1e-12)) : null,
        live: live ? (N + a.D + a.peakAt) / this.sr * 1000 : null,
        learning: cancel && a.learn > 0, measuring: !!this.meas,
      });
      this.mx = { in: 0, l: 0, r: 0 };
    }
    return true;
  }
}

if (isWorklet) registerProcessor('rack', RackProcessor);
else if (typeof globalThis === 'object') globalThis.__rack = { Reverb, Plate, Hall, Delay, Slot, AEC, RackProcessor, makeFFT, N };
