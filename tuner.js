// Vector Rack: guitar tuner. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
// Pitch detection is YIN (de Cheveigné and Kawahara 2002). Nothing here touches the DOM at module load,
// so Node can import yin() for the tests.

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const STRINGS = [['E', 2], ['A', 2], ['D', 3], ['G', 3], ['B', 3], ['E', 4]];   // standard tuning, low to high
const MIN_HZ = 40, MAX_HZ = 1500;
const GATE = 0.003;          // RMS below this (about −50 dBFS) counts as no signal
const HOLD_MS = 1200;        // how long the last reading stays lit after the signal drops
const MEDIAN_N = 5;          // frames in the median
const A4_KEY = 'vector-rack-a4';

// YIN on one buffer. Returns { hz, clarity }; hz is null when no period passes the threshold.
// Steps: difference function d(tau), cumulative mean normalised difference d'(tau), the first tau with
// d' below the threshold followed down to its local minimum, then parabolic interpolation on d(tau).
export function yin(buf, sampleRate, threshold = 0.12, minHz = MIN_HZ, maxHz = MAX_HZ) {
  const N = buf.length, W = N >> 1;                           // integration window: half the buffer
  const tauMin = Math.max(2, Math.floor(sampleRate / maxHz));
  const tauMax = Math.min(N - W - 1, Math.ceil(sampleRate / minHz));
  if (tauMax <= tauMin + 1) return { hz: null, clarity: 0 };
  const d = new Float64Array(tauMax + 2), dn = new Float64Array(tauMax + 2);
  dn[0] = 1;
  let sum = 0, found = -1, last = 0;
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let s = 0;
    for (let j = 0; j < W; j++) { const v = buf[j] - buf[j + tau]; s += v * v; }
    d[tau] = s; sum += s; last = tau;
    dn[tau] = sum > 0 ? s * tau / sum : 1;
    if (found < 0) { if (tau >= tauMin && tau <= tauMax && dn[tau] < threshold) found = tau; }
    else if (dn[tau] >= dn[tau - 1]) break;                     // past the local minimum of d'
  }
  if (found < 0) return { hz: null, clarity: 0 };
  let b = found;
  while (b + 1 <= last && dn[b + 1] < dn[b]) b++;
  // the minimum of d can sit one lag either side of the minimum of d'
  if (b + 1 <= last && d[b + 1] < d[b]) b++;
  else if (b - 1 >= 1 && d[b - 1] < d[b]) b--;
  let period = b;
  if (b - 1 >= 1 && b + 1 <= last) {
    const a = d[b - 1], c = d[b], e = d[b + 1], den = a - 2 * c + e;
    if (den > 0) period = b + Math.max(-1, Math.min(1, 0.5 * (a - e) / den));
  }
  const hz = sampleRate / period;
  if (!(hz >= minHz && hz <= maxHz)) return { hz: null, clarity: 0 };
  return { hz, clarity: Math.max(0, Math.min(1, 1 - Math.min(dn[b], dn[found]))) };
}

// MIDI note number (fractional) for a frequency, given the A4 reference
export const midiOf = (hz, a4 = 440) => 69 + 12 * Math.log2(hz / a4);
export function noteOf(hz, a4 = 440) {
  const m = midiOf(hz, a4), n = Math.round(m);
  return { name: NAMES[((n % 12) + 12) % 12], octave: Math.floor(n / 12) - 1, cents: (m - n) * 100, midi: n };
}

const CSS = `
.tuner.tn-on { touch-action:none; overscroll-behavior:contain; padding:calc(16px + env(safe-area-inset-top)) 12px calc(16px + env(safe-area-inset-bottom)); }
.tn { width:min(92vw, 400px); display:grid; gap:12px; justify-items:center; background:#20242b; border:1px solid #2c303a; border-radius:12px; padding:14px 14px 16px; box-shadow:0 0 0 1px rgba(0,0,0,.6),0 2px 12px 2px rgba(0,0,0,.55); }
.tn-head { justify-self:stretch; display:flex; align-items:center; font-weight:750; letter-spacing:.14em; font-size:13px; }
.tn-head .tn-sig { margin-left:auto; font:600 9.5px var(--mono); letter-spacing:.1em; color:#6f7a99; }
.tn-read { display:grid; justify-items:center; gap:4px; transition:opacity .25s; }
.tn.dim .tn-read, .tn.dim .tn-meter { opacity:.32; }
.tn-note { display:flex; align-items:baseline; gap:2px; font:600 76px/1 var(--mono); color:#e9eaee; min-height:76px; }
.tn-note sub { font:600 24px var(--mono); color:#a7acb8; vertical-align:baseline; }
.tn.ok .tn-note b { color:#3ddc84; }
.tn-hz { font:500 13px var(--mono); color:#a7acb8; white-space:nowrap; }
.tn-hz b { color:#e9eaee; font-weight:600; }
.tn-meter { position:relative; justify-self:stretch; height:54px; transition:opacity .25s; }
.tn-track { position:absolute; left:0; right:0; top:8px; height:26px; background:#0c0d10; border:1px solid #2c303a; border-radius:5px; overflow:hidden; }
.tn-zone { position:absolute; left:45%; width:10%; top:0; bottom:0; background:#1b3a26; box-shadow:inset 1px 0 #2fd16f,inset -1px 0 #2fd16f; }
.tn-tick { position:absolute; bottom:0; width:1px; height:7px; background:#4a4f5b; transform:translateX(-50%); }
.tn-tick.m { height:13px; background:#6f7a99; }
.tn-tick.z { height:100%; background:#7d8290; }
.tn-needle { position:absolute; top:2px; height:38px; width:3px; margin-left:-1.5px; border-radius:2px; background:var(--gold); box-shadow:0 0 8px rgba(217,170,63,.7); left:50%; transition:left .08s linear; }
.tn.ok .tn-needle { background:#3ddc84; box-shadow:0 0 10px rgba(61,220,132,.8); }
.tn.idle .tn-needle { opacity:0; }
.tn-scale { position:absolute; left:0; right:0; top:38px; height:12px; font:500 9px var(--mono); color:#6f7a99; }
.tn-scale span { position:absolute; transform:translateX(-50%); white-space:nowrap; }
.tn-scale span:first-child { transform:none; } .tn-scale span:last-child { transform:translateX(-100%); }
.tn-fs { justify-self:stretch; display:flex; justify-content:space-between; font:700 9.5px var(--mono); letter-spacing:.12em; color:#4a4f5b; margin-top:-6px; }
.tn-fs .on { color:var(--gold); }
.tn-str { display:flex; gap:5px; flex-wrap:wrap; justify-content:center; }
.tn-str span { font:600 11px var(--mono); color:#6f7a99; border:1px solid #2c303a; border-radius:5px; padding:4px 6px; background:#14161b; min-width:32px; text-align:center; }
.tn-str span.on { color:#f3a33b; border-color:#f3a33b; background:#2b2218; }
.tn-str span.on.ok { color:#3ddc84; border-color:#3ddc84; background:#14261b; }
.tn-ref { display:flex; align-items:center; gap:10px; font:500 12px var(--mono); color:#a7acb8; }
.tn-ref b { color:#e9eaee; font-weight:600; }
.tn-ref button { width:44px; height:36px; border:1px solid #3a3f4a; border-radius:7px; background:#1e2128; color:var(--gold); font:600 18px/1 var(--mono); padding:0; touch-action:manipulation; }
.tn-ref button:disabled { color:#4a4f5b; }
.tn-close { justify-self:stretch; min-height:52px; border:1px solid #3a3f4a; border-radius:9px; background:#1e2128; font:700 14px var(--mono); letter-spacing:.14em; color:#e9eaee; touch-action:manipulation; }
.tn-close:active { background:#2b2218; border-color:#f3a33b; color:#f3a33b; }
.tn-msg { font-size:12px; color:#a7acb8; text-align:center; line-height:1.45; }
@media (max-height:600px) { .tn-note { font-size:56px; min-height:56px; } .tn { gap:8px; } }
`;
function injectStyle() {
  if (document.getElementById('tuner-style')) return;
  const s = document.createElement('style');
  s.id = 'tuner-style'; s.textContent = CSS;
  document.head.appendChild(s);
}
function loadA4() {
  try { const v = +localStorage.getItem(A4_KEY); if (v >= 430 && v <= 450) return v; } catch {}
  return 440;
}
function saveA4(v) { try { localStorage.setItem(A4_KEY, String(v)); } catch {} }
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// Opens the tuner in `overlay`. Returns close(), which is also what the CLOSE button and Escape call.
export function openTuner({ ctx, source, overlay, onClose } = {}) {
  injectStyle();
  let a4 = loadA4();
  const ticks = [];
  for (let c = -50; c <= 50; c += 5) ticks.push(`<i class="tn-tick${c === 0 ? ' z' : c % 25 === 0 ? ' m' : ''}" style="left:${c + 50}%"></i>`);
  const labels = [-50, -25, -10, 0, 10, 25, 50].map((c) => `<span style="left:${c + 50}%">${c > 0 ? '+' + c : c < 0 ? '−' + -c : '0'}</span>`).join('');
  overlay.innerHTML = `<div class="tn dim idle" role="dialog" aria-label="Tuner">
    <div class="tn-head">TUNER<span class="tn-sig">NO SIGNAL</span></div>
    <div class="tn-read">
      <div class="tn-note"><b>—</b><sub></sub></div>
      <div class="tn-hz"><b class="tn-f">—</b> Hz · <b class="tn-c">—</b> cents</div>
    </div>
    <div class="tn-meter"><div class="tn-track"><div class="tn-zone"></div>${ticks.join('')}</div><div class="tn-needle"></div><div class="tn-scale">${labels}</div></div>
    <div class="tn-fs"><span class="tn-flat">♭ FLAT</span><span class="tn-sharp">SHARP ♯</span></div>
    <div class="tn-str">${STRINGS.map(([n, o]) => `<span data-n="${n}${o}">${n}${o}</span>`).join('')}</div>
    <div class="tn-ref"><button class="tn-dn" aria-label="Lower A4">−</button><span>A4 = <b class="tn-a4">${a4}</b> Hz</span><button class="tn-up" aria-label="Raise A4">+</button></div>
    <button class="tn-close">CLOSE</button>
  </div>`;
  overlay.classList.add('open', 'tn-on');
  const q = (s) => overlay.querySelector(s);
  const root = q('.tn'), nameEl = q('.tn-note b'), octEl = q('.tn-note sub'), fEl = q('.tn-f'), cEl = q('.tn-c');
  const needle = q('.tn-needle'), sig = q('.tn-sig'), flat = q('.tn-flat'), sharp = q('.tn-sharp'), a4El = q('.tn-a4');
  const strs = [...overlay.querySelectorAll('.tn-str span')], dn = q('.tn-dn'), up = q('.tn-up');

  let analyser = null, raf = 0, closed = false;
  const paintA4 = () => { a4El.textContent = a4; dn.disabled = a4 <= 430; up.disabled = a4 >= 450; };
  paintA4();
  dn.addEventListener('click', (e) => { e.stopPropagation(); if (a4 > 430) { a4--; saveA4(a4); paintA4(); } });
  up.addEventListener('click', (e) => { e.stopPropagation(); if (a4 < 450) { a4++; saveA4(a4); paintA4(); } });

  function close() {
    if (closed) return;
    closed = true;
    cancelAnimationFrame(raf);
    if (analyser) { try { source.disconnect(analyser); } catch {} try { analyser.disconnect(); } catch {} analyser = null; }
    document.removeEventListener('keydown', onKey);
    overlay.classList.remove('open', 'tn-on');
    overlay.innerHTML = '';
    if (onClose) onClose();
  }
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  // click rather than pointerup: hiding the overlay on pointerup lets iOS deliver the click to whatever is underneath
  q('.tn-close').addEventListener('click', (e) => { e.stopPropagation(); close(); });

  if (!ctx || !source) {
    q('.tn-read').innerHTML = '<div class="tn-msg">Start the rack first. The tuner listens to the microphone the rack has open.</div>';
    return close;
  }

  analyser = ctx.createAnalyser();
  analyser.fftSize = 4096;
  analyser.smoothingTimeConstant = 0;
  source.connect(analyser);                                    // not connected to the destination: the tuner makes no sound
  const buf = new Float32Array(analyser.fftSize);
  const bytes = analyser.getFloatTimeDomainData ? null : new Uint8Array(analyser.fftSize);
  const sr = ctx.sampleRate, hist = [];
  let lastHz = 0, lastSeen = -1e9;

  function frame(t) {
    if (closed) return;
    raf = requestAnimationFrame(frame);
    if (bytes) { analyser.getByteTimeDomainData(bytes); for (let i = 0; i < bytes.length; i++) buf[i] = (bytes[i] - 128) / 128; }
    else analyser.getFloatTimeDomainData(buf);
    let e = 0;
    for (let i = 0; i < buf.length; i++) e += buf[i] * buf[i];
    const rms = Math.sqrt(e / buf.length);
    const r = rms >= GATE ? yin(buf, sr, 0.12) : { hz: null };
    if (r.hz) {
      if (t - lastSeen > 250) hist.length = 0;                 // a new note after a gap: do not mix in the old one
      hist.push(r.hz); if (hist.length > MEDIAN_N) hist.shift();
      lastHz = median(hist); lastSeen = t;
    }
    const live = t - lastSeen < HOLD_MS;
    sig.textContent = r.hz ? 'LISTENING' : live ? 'HOLD' : rms >= GATE ? 'NO PITCH' : 'NO SIGNAL';
    root.classList.toggle('dim', !live);
    root.classList.toggle('idle', !lastHz);
    if (!lastHz) return;
    const n = noteOf(lastHz, a4), c = n.cents, ok = live && Math.abs(c) <= 5;
    root.classList.toggle('ok', ok);
    nameEl.textContent = n.name; octEl.textContent = n.octave;
    fEl.textContent = lastHz.toFixed(lastHz < 100 ? 2 : 1);
    cEl.textContent = (c >= 0.05 ? '+' : c <= -0.05 ? '−' : '') + Math.abs(c).toFixed(1);
    needle.style.left = (50 + Math.max(-50, Math.min(50, c))) + '%';
    flat.classList.toggle('on', live && c < -5); sharp.classList.toggle('on', live && c > 5);
    const key = n.name + n.octave;
    for (const s of strs) { const on = s.dataset.n === key; s.classList.toggle('on', on); s.classList.toggle('ok', on && ok); }
  }
  raf = requestAnimationFrame(frame);
  return close;
}
