// Vector Rack: the worklet's reverb, plate, hall and delay against Abliterator's postfx.py.
// Copyright (C) 2026 David M. Berry
// SPDX-License-Identifier: GPL-3.0-or-later
//
// First render Abliterator's output (test/render_py.py writes _tmp/dsp/), then:
//   node test/dsp.test.mjs
// Cases marked "samples" compare the full output sample by sample (max |diff| under 1e-9). Cases marked "stats"
// (the hall, and the plate's 1980s and 1970s colours, whose random segments use another hash) compare T60 from the
// energy decay curve (within 5%), RMS of the full output (within 1 dB) and the wet signal's spectral centroid
// (within 5%). Exits 1 if a case fails that is not marked as expected to.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, '_tmp', 'dsp');
const TOL = 1e-9;

globalThis.sampleRate = 48000;
vm.runInThisContext(fs.readFileSync(path.join(ROOT, 'rack-worklet.js'), 'utf8'), { filename: 'rack-worklet.js' });
const R = globalThis.__rack;
const KINDS = { reverb: R.Reverb, plate: R.Plate, hall: R.Hall, delay: R.Delay };

if (!fs.existsSync(path.join(DIR, 'manifest.json'))) {
  console.error('no _tmp/dsp/manifest.json: run test/render_py.py with Abliterator\'s interpreter first');
  process.exit(2);
}
const M = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
const load = (f) => { const b = fs.readFileSync(f); return new Float64Array(b.buffer, b.byteOffset, b.length / 8); };

function render(kind, params, x, n) {            // x interleaved (n x 2); gives the full output, interleaved
  const fx = new KINDS[kind](M.sr), B = R.N;
  fx.setNow(params);
  const xL = new Float64Array(B), xR = new Float64Array(B), y = new Float64Array(2 * n);
  for (let i0 = 0; i0 < n; i0 += B) {
    const k = Math.min(B, n - i0);
    xL.fill(0); xR.fill(0);
    for (let i = 0; i < k; i++) { xL[i] = x[2 * (i0 + i)]; xR[i] = x[2 * (i0 + i) + 1]; }
    fx.process(xL, xR, k);
    for (let i = 0; i < k; i++) { y[2 * (i0 + i)] = xL[i] * fx.d + fx.wL[i]; y[2 * (i0 + i) + 1] = xR[i] * fx.d + fx.wR[i]; }
  }
  return y;
}

function compare(a, b) {
  let max = 0, first = -1;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d > max) max = d;
    if (first < 0 && d > TOL) first = i >> 1;
  }
  return { max, first };
}

const wet = (y, x, dry) => y.map((v, i) => v - x[i] * dry);
const db = (v) => 10 * Math.log10(v);

function rms(y) { let s = 0; for (const v of y) s += v * v; return Math.sqrt(s / y.length); }

function t60(w) {                                  // Schroeder backward integral of L^2 + R^2, line fitted from -5 to -25 dB
  const n = w.length / 2, e = new Float64Array(n);
  let s = 0;
  for (let i = n - 1; i >= 0; i--) { s += w[2 * i] ** 2 + w[2 * i + 1] ** 2; e[i] = s; }
  let sx = 0, sy = 0, sxx = 0, sxy = 0, k = 0;
  for (let i = 0; i < n; i++) {
    const d = db(e[i] / e[0]);
    if (d > -5) continue;
    if (d < -25) break;
    const t = i / M.sr; sx += t; sy += d; sxx += t * t; sxy += t * d; k++;
  }
  const slope = (k * sxy - sx * sy) / (k * sxx - sx * sx);
  return -60 / slope;
}

const FN = 1 << 18, fft = R.makeFFT(FN), re = new Float64Array(FN), im = new Float64Array(FN);
function centroid(w) {                             // of the summed power spectra of L and R
  const n = Math.min(w.length / 2, FN), pw = new Float64Array(FN / 2);
  for (let c = 0; c < 2; c++) {
    re.fill(0); im.fill(0);
    for (let i = 0; i < n; i++) re[i] = w[2 * i + c];
    fft(re, im, false);
    for (let k = 0; k < FN / 2; k++) pw[k] += re[k] * re[k] + im[k] * im[k];
  }
  let num = 0, den = 0;
  for (let k = 0; k < FN / 2; k++) { num += k * M.sr / FN * pw[k]; den += pw[k]; }
  return num / den;
}

const rows = [];
let bad = 0;
for (const [name, c] of Object.entries(M.cases)) {
  const expected = /expected FAIL/.test(c.note);
  for (const inp of M.inputs) {
    const x = load(path.join(DIR, 'in', `${inp}.f64`));
    const py = load(path.join(DIR, 'py', `${name}.${inp}.f64`));
    const js = render(c.kind, c.js, x, M.n);
    if (c.mode === 'samples') {
      const { max, first } = compare(py, js);
      const pass = max <= TOL;
      rows.push([name, inp, `max |diff| ${max.toExponential(2)}`, first < 0 ? '-' : `first > 1e-9 at ${first}`, pass ? 'PASS' : expected ? 'FAIL (expected)' : 'FAIL']);
      if (!pass && !expected) bad++;
    } else {
      const wp = wet(py, x, c.dry), wj = wet(js, x, c.dry);
      const r = db(rms(js) ** 2 / rms(py) ** 2), rw = db(rms(wj) ** 2 / rms(wp) ** 2);
      const cp = centroid(wp), cj = centroid(wj), cd = (cj - cp) / cp;
      let txt = `RMS ${r >= 0 ? '+' : ''}${r.toFixed(2)} dB (wet ${rw >= 0 ? '+' : ''}${rw.toFixed(2)}), centroid ${cp.toFixed(0)} / ${cj.toFixed(0)} Hz (${(100 * cd).toFixed(1)}%)`;
      let pass = Math.abs(r) <= 1 && Math.abs(cd) <= 0.05;
      if (inp === 'impulse') {
        const tp = t60(wp), tj = t60(wj), td = (tj - tp) / tp;
        txt += `, T60 ${tp.toFixed(2)} / ${tj.toFixed(2)} s (${(100 * td).toFixed(1)}%)`;
        pass = pass && Math.abs(td) <= 0.05;
      }
      rows.push([name, inp, txt, 'py / js', pass ? 'PASS' : expected ? 'FAIL (expected)' : 'FAIL']);
      if (!pass && !expected) bad++;
    }
  }
}

const w = [0, 1, 2, 3].map((j) => Math.max(...rows.map((r) => r[j].length)));
for (const r of rows) console.log(r.map((v, j) => (j < 4 ? v.padEnd(w[j]) : v)).join('  '));
console.log(bad ? `\n${bad} unexpected FAIL` : '\nall PASS (or expected FAIL)');
process.exit(bad ? 1 : 0);
