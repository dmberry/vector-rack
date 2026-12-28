// Vector Rack: the page. Copyright (C) 2026 David M. Berry. SPDX-License-Identifier: GPL-3.0-or-later
import { PRESETS } from './presets.js';
import { openTuner } from './tuner.js';

export const VERSION = '0.2.3';
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const MAX_FX = 8;

// [key, label, low, high, default, scale, unit], as Abliterator's postfx.TYPES
export const TYPES = {
  reverb: { label: 'Reverb', params: [['size', 'Decay', 0.3, 20, 4, 'log', 's'], ['damp', 'Damp', 0, 1, 0.5, 'lin', ''], ['predelay', 'Pre-delay', 0, 200, 20, 'lin', 'ms'], ['mix', 'Mix', 0, 1, 1, 'lin', '']] },
  plate: { label: 'Plate', params: [['decay', 'Decay', 0.2, 20, 2.5, 'log', 's'], ['size', 'Size', 0.5, 2, 1, 'lin', ''], ['predelay', 'Pre-delay', 0, 200, 10, 'lin', 'ms'], ['damp', 'Damp', 0, 1, 0.3, 'lin', ''], ['mod', 'Mod', 0, 1, 0.5, 'lin', ''], ['mix', 'Mix', 0, 1, 1, 'lin', ''], ['colour', 'Colour', 0, 2, 0, 'choice:2020s,1980s,1970s', '']] },
  hall: { label: 'Hall', params: [['size', 'Decay', 0.3, 20, 3, 'log', 's'], ['damp', 'Damp', 0, 1, 0.5, 'lin', ''], ['predelay', 'Pre-delay', 0, 200, 20, 'lin', 'ms'], ['mod', 'Mod', 0, 1, 0.5, 'lin', ''], ['mix', 'Mix', 0, 1, 1, 'lin', ''], ['colour', 'Colour', 0, 2, 0, 'choice:2020s,1980s,1970s', '']] },
  delay: { label: 'Delay', params: [['time', 'Time', 20, 1500, 375, 'log', 'ms'], ['feedback', 'Feedback', 0, 0.95, 0.4, 'lin', ''], ['damp', 'Damp', 0, 1, 0.4, 'lin', ''], ['mix', 'Mix', 0, 1, 1, 'lin', ''], ['pingpong', 'Ping-pong', 0, 1, 1, 'toggle', '']] },
};
const AEC_PARAMS = [['strength', 'Strength', 0, 1, 0.5, 'lin', ''], ['tail', 'Tail', 20, 200, 80, 'lin', 'ms'], ['path', 'Path delay', 0, 150, 0, 'lin', 'ms'], ['suppress', 'Suppress', 0, 1, 0.6, 'lin', '']];
const COLOURS = ['#d6453d', '#3a78d8', '#e3b23c'];

const defaults = (type) => Object.fromEntries(TYPES[type].params.map((p) => [p[0], p[4]]));
let uid = 1;
const fresh = (type, params) => ({ id: `f${Date.now().toString(36)}${uid++}`, type, on: true, params: { ...defaults(type), ...(params || {}) } });

function initial() {
  return {
    chain: [fresh('plate'), fresh('delay')],
    aec: { engine: 'rack', on: true, strength: 0.5, tail: 80, path: 0, suppress: 0.6, auto: true },
    monitor: 'none', dry: false, measured: null, session: 'auto', lowcut: 0, v: 5,
  };
}
let S;
try { S = JSON.parse(localStorage.getItem('vector-rack')) || initial(); } catch { S = initial(); }
if (!S.chain || !S.aec) S = initial();
if (!(S.v >= 2)) { S.chain.forEach((c) => { c.params.mix = 1; }); S.session = S.session || 'auto'; S.v = 2; }   // 0.1.2: every Mix at 100%
if (S.v === 2 || S.v === 3) { S.session = 'auto'; S.v = 4; }   // 0.2.2: back to Safari's own session; 0.2.1's setting stopped the audio on iPhone
if (S.v === 4) { S.monitor = 'none'; S.lowcut = 0; S.v = 5; }   // 0.2.3: the output starts off until a mode is picked
const save = () => { try { localStorage.setItem('vector-rack', JSON.stringify(S)); } catch {} };

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; };

// ---------- audio ----------
const A = { ctx: null, node: null, stream: null, src: null, running: false, bypass: false, cut: false };
// inside the iOS app the page drives the native C rack through window.webkit.messageHandlers.rack
const NATIVE = !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rack);
const post = (m) => (NATIVE ? window.webkit.messageHandlers.rack.postMessage(m) : A.node && A.node.port.postMessage(m));
let nativeWait = null;
window.__native = (d) => {
  if (d.type === 'started' || d.type === 'error') { if (d.figures) A.figs = d.figures; if (nativeWait) { nativeWait(d); nativeWait = null; } }
  else if (d.type === 'measured') applyMeasured(d.ms, d.ok);
  else { if (d.figures) A.figs = d.figures; onMsg(d); }
};
function sendAll() {
  sendChain(); sendAec();
  sendMon(); post({ type: 'dry', on: S.dry }); post({ type: 'lowcut', hz: lowcutHz() });
  post({ type: 'bypass', on: A.bypass }); post({ type: 'cut', on: A.cut }); post({ type: 'lowcpu', on: !!S.lowcpu });
}
const sendChain = () => post({ type: 'chain', chain: S.chain.map((c) => ({ id: c.id, type: c.type, on: c.on, params: c.params })) });
const sendAec = () => post({ type: 'aec', ...S.aec });
const sendMon = () => post({ type: 'monitor', speaker: S.monitor === 'speaker', mute: S.monitor === 'none' });
// the low cut knob: the first 3% of its travel is Off, the rest sweeps 20 to 300 Hz on a log scale
const lowcutHz = () => (S.lowcut || 0) < 0.03 ? 0 : 20 * Math.pow(15, (S.lowcut - 0.03) / 0.97);
const OUT_OFF = 'Output is off. Pick headphones or speaker.';

async function getMic() {
  const safari = S.monitor === 'speaker' && S.aec.engine === 'safari' && S.aec.on;
  const c = { echoCancellation: safari, noiseSuppression: false, autoGainControl: false, channelCount: 1, latency: 0 };
  return navigator.mediaDevices.getUserMedia({ audio: c, video: false });
}
async function start() {
  if (NATIVE) {
    const d = await new Promise((res) => { nativeWait = res; post({ type: 'start', speaker: S.monitor === 'speaker' }); });
    if (d.type === 'error') { status(d.message); paintTop(); return; }
    A.running = true; sendAll(); status(''); paintTop(); return;
  }
  try {
    // On iOS, opening the mic switches Safari's session to play-and-record (voice-chat volume, WebKit bugs 218012, 236219).
    // 'record' sets that type before the mic opens, as the WebKit developers advise, so the session does not change under the
    // context. 'auto' leaves it to Safari. 'reroute' is a sequence reported to move the output back to the loudspeaker.
    const as = navigator.audioSession;
    if (as) { try { as.type = S.session === 'auto' ? 'auto' : 'play-and-record'; } catch {} }
    const ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 0, sampleRate: 48000 });
    await ctx.audioWorklet.addModule('rack-worklet.js?v=' + VERSION);
    const node = new AudioWorkletNode(ctx, 'rack', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    node.port.onmessage = (ev) => onMsg(ev.data);
    A.ctx = ctx; A.node = node;
    A.stream = await getMic();
    if (as && S.session === 'reroute') {
      try { await new Promise((r) => setTimeout(r, 150)); as.type = 'playback'; await new Promise((r) => setTimeout(r, 150)); as.type = 'play-and-record'; } catch {}
    }
    A.src = ctx.createMediaStreamSource(A.stream);
    A.src.connect(node);
    if (S.out === 'element') {                                 // through an <audio> element: slower, but iOS may send it to the loudspeaker
      const dest = ctx.createMediaStreamDestination();
      node.connect(dest);
      A.el = new Audio(); A.el.playsInline = true; A.el.srcObject = dest.stream;
      await A.el.play();
    } else node.connect(ctx.destination);
    await ctx.resume();
    // iOS can stop the context or mute the mic when it changes the audio session: try to resume, and say what happened
    ctx.onstatechange = () => {
      if (!A.running || A.ctx !== ctx || ctx.state === 'running' || ctx.state === 'closed') return;
      const was = ctx.state;
      status(`iOS ${was === 'interrupted' ? 'interrupted' : 'paused'} the audio. Resuming…`);
      ctx.resume().then(() => { if (ctx.state === 'running') status(''); else status(`Audio ${ctx.state}. Tap stop, then play.`); },
        () => status(`Audio ${was}. Tap stop, then play.`));
    };
    const tr = A.stream.getAudioTracks()[0];
    if (tr) {
      tr.onmute = () => { if (A.running) status('iOS muted the microphone. Tap stop, then play.'); };
      tr.onunmute = () => { if (A.running) status(''); };
      tr.onended = () => { if (A.running) status('The microphone stopped. Tap stop, then play.'); };
    }
    A.running = true;
    sendChain(); sendAec();
    sendMon(); post({ type: 'dry', on: S.dry }); post({ type: 'lowcut', hz: lowcutHz() });
    post({ type: 'bypass', on: A.bypass }); post({ type: 'cut', on: A.cut }); post({ type: 'lowcpu', on: !!S.lowcpu });
    status(S.monitor === 'none' ? OUT_OFF : IOS && S.monitor === 'speaker' ? 'Quiet? Press volume up now: with the mic open, Safari uses the call volume, which is set separately.' : '');
  } catch (e) {
    status(e && e.name === 'NotAllowedError' ? 'Microphone access was refused. Allow it in Settings, Safari, Microphone.' : 'Could not start audio: ' + (e && e.message || e));
    stop();
  }
  paintTop();
}
async function stop() {
  if (A.closeTuner) A.closeTuner();
  if (NATIVE) { post({ type: 'stop' }); A.running = false; paintTop(); return; }
  A.running = false;
  if (A.stream) A.stream.getTracks().forEach((t) => t.stop());
  if (A.el) { try { A.el.pause(); } catch {} A.el.srcObject = null; A.el = null; }
  if (A.ctx) try { await A.ctx.close(); } catch {}
  if (navigator.audioSession) try { navigator.audioSession.type = 'auto'; } catch {}
  A.ctx = A.node = A.stream = A.src = null;
  paintTop();
}
async function remic() {                                       // a change between Safari's canceller and none needs a new mic stream
  if (!A.running || NATIVE) return;
  if (A.closeTuner) A.closeTuner();
  const s = await getMic();
  if (A.src) A.src.disconnect();
  if (A.stream) A.stream.getTracks().forEach((t) => t.stop());
  A.stream = s; A.src = A.ctx.createMediaStreamSource(s); A.src.connect(A.node);
}

// ---------- meters, latency ----------
const M = { in: { v: -90, pk: -90, t: 0 }, l: { v: -90, pk: -90, t: 0 }, r: { v: -90, pk: -90, t: 0 }, cut: null, live: null, hist: [] };
const SEG = 60;
const db = (x) => (x > 1e-6 ? 20 * Math.log10(x) : -120);
function onMsg(d) {
  if (d.type === 'meters') {
    const now = performance.now();
    for (const k of ['in', 'l', 'r']) {
      const m = M[k], v = db(d[k]);
      m.v = Math.max(v, m.v); if (v >= m.pk) { m.pk = v; m.t = now; }
    }
    M.cut = d.cut; M.live = d.live; M.learning = d.learning; M.measuring = d.measuring;
    if (d.live) { M.hist.push(d.live); if (M.hist.length > 60) M.hist.shift(); }
  } else if (d.type === 'measure') finishMeasure(d);
  else if (d.type === 'autocut') { A.cut = true; status('Feedback: the output was cut. Tap CUT to bring it back.'); paintTop(); }
}
function bar(dbv, peak) {
  let h = '';
  for (let i = 0; i < SEG; i++) { const lo = -60 + i, z = lo >= -3 ? 'r' : lo >= -12 ? 'a' : ''; h += `<i class="${z}${dbv > lo ? ' on' : ''}"></i>`; }
  return h + (peak > -60 ? `<b style="left:calc(${Math.min(100, (peak + 60) / 60 * 100)}% - 1px)"></b>` : '');
}
function buildMeters() {
  const ticks = [-60, -48, -36, -24, -18, -12, -6, -3, 0].map((d) => `<span style="left:${(d + 60) / 60 * 100}%">${d}</span>`).join('');
  $('pm').innerHTML = '<span class="ch">IN</span><div class="bar" id="m-in"></div><span class="ch">OUT L</span><div class="bar" id="m-l"></div><span class="ch">OUT R</span><div class="bar" id="m-r"></div><span></span><div class="scale">' + ticks + '</div>';
}
let lastT = performance.now();
function frame(t) {
  const dt = (t - lastT) / 1000; lastT = t;
  for (const k of ['in', 'l', 'r']) {
    const m = M[k];
    if (!A.running) { m.v = -90; m.pk = -90; }
    $('m-' + k).innerHTML = bar(m.v, m.pk);
    m.v -= 26 * dt;                                            // fall 26 dB a second
    if (t - m.t > 1500) m.pk -= 20 * dt;                       // the peak holds 1.5 s
  }
  const cutEl = $('aec-cut');
  if (cutEl) {
    const on = A.running && M.cut !== null;
    const v = on ? Math.max(0, Math.min(48, M.cut)) : 0;
    cutEl.innerHTML = Array.from({ length: 48 }, (_, i) => `<i class="${i < v ? 'on' : ''}"></i>`).join('');
    $('aec-cutv').textContent = on ? `−${M.cut.toFixed(0)} dB` : '—';
    $('aec-note').textContent = !A.running ? '' : S.monitor === 'none' ? 'Output is off' : S.monitor !== 'speaker' ? 'Off on headphones: no echo path' : M.learning ? 'Learning the echo path… keep quiet' : '';
  }
  // round trip: live from the canceller on the speaker, otherwise the last measurement
  const live = A.running && S.monitor === 'speaker' && M.live;
  const v = live ? M.live : S.measured;
  $('rt').textContent = v ? v.toFixed(1) : '—';
  $('rtsrc').textContent = M.measuring ? 'measuring…' : live ? 'live · echo path' : S.measured ? 'measured' : 'not measured';
  if (NATIVE && A.figs) {
    $('lin').textContent = (A.figs.input + A.figs.buffer).toFixed(1);
    $('lout').textContent = (A.figs.output + A.figs.buffer).toFixed(1);
  } else if (A.ctx) {
    const base = A.ctx.baseLatency, out = A.ctx.outputLatency, tr = A.stream && A.stream.getAudioTracks()[0], inl = tr && tr.getSettings && tr.getSettings().latency;
    $('lout').textContent = isFinite(out) && out > 0 ? ((out + (base || 0)) * 1000).toFixed(1) : isFinite(base) ? (base * 1000).toFixed(1) : '—';
    $('lin').textContent = isFinite(inl) && inl > 0 ? (inl * 1000).toFixed(1) : '—';
  }
  const h = M.hist;
  if (h.length > 1) {
    const lo = Math.min(...h) - 2, hi = Math.max(...h) + 2;
    $('sparkl').setAttribute('points', h.map((x, i) => `${(i / 59) * 120},${26 - ((x - lo) / (hi - lo)) * 26}`).join(' '));
  }
  requestAnimationFrame(frame);
}

function measure() {
  if (!A.running) { status('Start the rack first, then Measure.'); return; }
  status(S.monitor !== 'phones' ? 'Measuring: three clicks from the speaker…' : 'Measuring: hold an earbud to the mic…');
  post({ type: 'measure' });
}
function finishMeasure(d) {
  const { mic, burst, starts, sr } = d, maxLag = Math.round(0.35 * sr), lags = [];
  let ok = 0;
  for (const s of starts) {
    let best = 0, at = -1, sum = 0, cnt = 0;
    for (let lag = 0; lag < maxLag; lag++) {
      let c = 0;
      const o = s + lag;
      if (o + burst.length > mic.length) break;
      for (let j = 0; j < burst.length; j++) c += mic[o + j] * burst[j];
      c = Math.abs(c); sum += c; cnt++;
      if (c > best) { best = c; at = lag; }
    }
    if (at >= 0 && best > 8 * (sum / Math.max(1, cnt))) { lags.push(at); ok++; }
  }
  if (!ok) { status('No click came back. Use the speaker, or hold an earbud to the mic, and Measure again.'); return; }
  lags.sort((a, b) => a - b);
  applyMeasured(lags[Math.floor(lags.length / 2)] / sr * 1000, ok);
}
function applyMeasured(ms, ok) {
  if (!ok) { status('No click came back. Use the speaker, or hold an earbud to the mic, and Measure again.'); return; }
  const sr = 48000, L = ms / 1000 * sr;
  S.measured = ms;
  if (S.aec.auto) { S.aec.path = Math.max(0, (L - 128 - 64) / sr * 1000); sendAec(); renderAec(); }
  save();
  status(`Round trip ${ms.toFixed(1)} ms (${ok} of 3 clicks).`);
  setTimeout(() => status(''), 5000);
}

// ---------- controls ----------
function status(t) { $('status').textContent = t || ''; }
function fmt(v, p) {
  const u = p[6];
  if (u === 's') return (v < 10 ? v.toFixed(1) : v.toFixed(0)) + ' s';
  if (u === 'ms') return (v < 10 ? v.toFixed(1) : v.toFixed(0)) + ' ms';
  return v.toFixed(2);
}
const toFrac = (v, p) => p[5] === 'log' ? Math.log(v / p[2]) / Math.log(p[3] / p[2]) : (v - p[2]) / (p[3] - p[2]);
const fromFrac = (f, p) => { f = Math.max(0, Math.min(1, f)); return p[5] === 'log' ? p[2] * Math.pow(p[3] / p[2], f) : p[2] + f * (p[3] - p[2]); };
function knobSvg(f, accent) {
  const a0 = -135, a = a0 + 270 * Math.max(0, Math.min(1, f)), r = 16, c = 22;
  const pt = (ang, rr) => [c + rr * Math.sin(ang * Math.PI / 180), c - rr * Math.cos(ang * Math.PI / 180)];
  const arc = (from, to) => { const [x1, y1] = pt(from, r), [x2, y2] = pt(to, r); return `M${x1} ${y1} A${r} ${r} 0 ${to - from > 180 ? 1 : 0} 1 ${x2} ${y2}`; };
  const [lx, ly] = pt(a, 10.5), [lx0, ly0] = pt(a, 3);
  return `<svg viewBox="0 0 44 44"><circle cx="22" cy="22" r="12.5" fill="#2a2e37" stroke="#3a3f4a"/><path d="${arc(a0, 135)}" fill="none" stroke="#2f333d" stroke-width="3" stroke-linecap="round"/>${f > 0.004 ? `<path d="${arc(a0, a)}" fill="none" stroke="${accent || '#d9aa3f'}" stroke-width="3" stroke-linecap="round"/>` : ''}<line x1="${lx0}" y1="${ly0}" x2="${lx}" y2="${ly}" stroke="#e9eaee" stroke-width="2.5" stroke-linecap="round"/></svg>`;
}
// a knob: drag up or down (180 px is the whole travel), double-tap for the default
function knob(p, get, set, accent, label) {
  const k = el('div', 'knob');
  k.dataset.key = p[0];
  const paint = () => { const v = get(); k.innerHTML = knobSvg(toFrac(v, p), accent) + `<div class="kv">${label ? label(v) : fmt(v, p)}</div><div class="kl">${p[1]}</div>`; };
  paint();
  let y0 = 0, f0 = 0, id = null, lastUp = 0;
  k.addEventListener('pointerdown', (e) => { id = e.pointerId; k.setPointerCapture(id); y0 = e.clientY; f0 = toFrac(get(), p); k.classList.add('active'); e.preventDefault(); });
  k.addEventListener('pointermove', (e) => { if (e.pointerId !== id) return; const f = f0 + (y0 - e.clientY) / 180; set(fromFrac(f, p)); paint(); });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null; k.classList.remove('active');
    const now = performance.now();
    if (Math.abs(e.clientY - y0) < 4) { if (now - lastUp < 320) { set(p[4]); paint(); lastUp = 0; return; } lastUp = now; }
  };
  k.addEventListener('pointerup', end); k.addEventListener('pointercancel', end);
  k.paint = paint;
  return k;
}
// iOS Safari does not always honour touch-action, so a finger on a knob or a grip stops the page scrolling here
document.addEventListener('touchstart', (e) => { if (e.target.closest && e.target.closest('.knob, .grip')) e.preventDefault(); }, { passive: false });
document.addEventListener('touchmove', (e) => { if (e.target.closest && e.target.closest('.knob, .grip')) e.preventDefault(); }, { passive: false });
function tap(node, fn) {                                       // a click that works the same for a finger and a mouse
  node.addEventListener('click', (e) => { e.stopPropagation(); fn(e); });
  return node;
}

// ---------- menus ----------
let openMenu = null;
function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }
document.addEventListener('pointerdown', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }, true);
function menu(anchor, items) {
  closeMenu();
  const m = el('div', 'menu');
  for (const it of items) {
    if (it.head) { m.appendChild(el('h6', '', it.head)); continue; }
    const b = el('button', it.hi ? 'hi' : '', `<b>${it.label}</b>${it.tip ? `<small>${it.tip}</small>` : ''}`);
    tap(b, () => { closeMenu(); it.fn(); });
    m.appendChild(b);
  }
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect(), w = m.offsetWidth, h = m.offsetHeight;
  let x = r.left + r.width / 2 - w / 2, y = r.bottom + 4 + window.scrollY;
  x = Math.max(10, Math.min(window.innerWidth - w - 10, x));
  if (r.bottom + h + 8 > window.innerHeight && r.top - h - 4 > 0) y = r.top - h - 4 + window.scrollY;
  m.style.left = x + 'px'; m.style.top = y + 'px';
  openMenu = m;
}
function addAt(i, anchor) {
  if (S.chain.length >= MAX_FX) { status(`The rack holds ${MAX_FX} effects at most.`); return; }
  menu(anchor, Object.entries(TYPES).map(([t, v]) => ({ label: v.label, tip: { reverb: 'An eight-line feedback delay network', plate: "Dattorro's plate, 1997, with 2020s, 1980s and 1970s colours", hall: 'A larger network whose delays wander', delay: 'Feedback delay, damped, optionally ping-pong' }[t], fn: () => { S.chain.splice(i, 0, fresh(t)); changed(true); } })));
}

// ---------- the rack ----------
function link(i, ci, fixed) {
  const l = el('div', 'link' + (fixed ? ' short' : ''));
  l.style.setProperty('--c', COLOURS[ci % 3]);
  l.dataset.at = i;
  l.appendChild(el('span', 'wire'));
  if (!fixed) { const p = el('button', 'plus', '<i>+</i>'); p.setAttribute('aria-label', 'Add an effect here'); tap(p, () => addAt(i, p)); l.appendChild(p); }
  return l;
}
function card(c, i) {
  const T = TYPES[c.type], f = el('div', 'fx' + (c.on ? '' : ' off'));
  f.dataset.id = c.id;
  const sh = el('div', 'sh');
  const grip = el('button', 'grip', '⋮⋮'); grip.setAttribute('aria-label', 'Drag to reorder');
  const led = el('button', 'led'); led.setAttribute('aria-label', c.on ? 'Bypass this effect' : 'Turn this effect on');
  tap(led, () => { c.on = !c.on; changed(true); });
  const pre = el('button', 'pre', '▾'); pre.setAttribute('aria-label', 'Presets');
  tap(pre, () => menu(pre, [{ head: T.label.toUpperCase() + ' PRESETS' }, { label: 'Default', fn: () => { c.params = defaults(c.type); changed(true); } }, ...(PRESETS[c.type] || []).map((p) => ({ label: p.name, tip: p.tip, fn: () => { c.params = { ...defaults(c.type), ...p.params, mix: 1 }; changed(true); } }))]));
  const x = el('button', 'x', '✕'); x.setAttribute('aria-label', 'Remove');
  tap(x, () => { S.chain = S.chain.filter((d) => d !== c); changed(true); });
  sh.append(grip, led, el('span', 'nm', T.label.toUpperCase()), el('span', 'no', String(i + 1)), el('span', 'sp'), pre, x);
  f.appendChild(sh);
  const knobs = T.params.filter((p) => !p[5].startsWith('choice') && p[5] !== 'toggle');
  const per = knobs.length > 4 ? 3 : knobs.length;
  for (let r = 0; r < knobs.length; r += per) {
    const row = el('div', 'krow');
    for (const p of knobs.slice(r, r + per)) row.appendChild(knob(p, () => c.params[p[0]], (v) => { c.params[p[0]] = v; changed(false); }));
    f.appendChild(row);
  }
  const foot = el('div', 'foot');
  for (const p of T.params) {
    if (p[5].startsWith('choice')) {
      const seg = el('div', 'seg c'); seg.appendChild(el('span', '', p[1].toUpperCase()));
      p[5].slice(7).split(',').forEach((name, j) => { const b = el('button', Math.round(c.params[p[0]]) === j ? 'on' : '', name); tap(b, () => { c.params[p[0]] = j; changed(true); }); seg.appendChild(b); });
      foot.appendChild(seg);
    } else if (p[5] === 'toggle') {
      const b = el('button', 'tog' + (c.params[p[0]] >= 0.5 ? ' on' : ''), p[1].toUpperCase());
      tap(b, () => { c.params[p[0]] = c.params[p[0]] >= 0.5 ? 0 : 1; changed(true); });
      foot.appendChild(b);
    }
  }
  if (foot.children.length) f.appendChild(foot);
  dragger(grip, f, c);
  return f;
}
function aecCard() {
  const a = S.aec, f = el('div', 'fx aec' + (a.on ? '' : ' off'));
  f.id = 'aec';
  const sh = el('div', 'sh');
  const led = el('button', 'led'); led.setAttribute('aria-label', 'Echo canceller on or off');
  tap(led, () => { a.on = !a.on; sendAec(); remic(); save(); renderAec(); });
  sh.append(led, el('span', 'nm', 'ECHO CANCEL'), el('span', 'no c', 'fixed · first'));
  f.appendChild(sh);
  const cr = el('div', 'cutrow', '<span class="ch" style="font:600 9px var(--mono);color:#7d8290">CUT</span><div class="bar cyan" id="aec-cut"></div><em id="aec-cutv">—</em>');
  f.appendChild(cr);
  const row = el('div', 'krow');
  for (const p of AEC_PARAMS) {
    row.appendChild(knob(p, () => a[p[0]], (v) => { a[p[0]] = v; if (p[0] === 'path') a.auto = false; sendAec(); save(); }, '#4ac6e8',
      p[0] === 'path' ? (v) => (a.auto ? (S.measured ? 'auto' : 'auto · 0') : fmt(v, p)) : null));
  }
  f.appendChild(row);
  const foot = el('div', 'foot');
  const seg = el('div', 'seg c'); seg.appendChild(el('span', '', 'ENGINE'));
  for (const [v, name] of (NATIVE ? [['rack', 'Rack']] : [['rack', 'Rack'], ['safari', 'Safari']])) { const b = el('button', a.engine === v ? 'on' : '', name); tap(b, () => { a.engine = v; sendAec(); remic(); save(); renderAec(); }); seg.appendChild(b); }
  const learn = el('button', 'tog', 'LEARN'); tap(learn, () => post({ type: 'learn' }));
  const auto = el('button', 'tog' + (a.auto ? ' on' : ''), 'AUTO PATH'); tap(auto, () => { a.auto = !a.auto; if (a.auto && S.measured) a.path = Math.max(0, S.measured - 4); sendAec(); save(); renderAec(); });
  foot.append(seg, learn, auto);
  f.appendChild(foot);
  f.appendChild(el('div', 'note2', '')).id = 'aec-note';
  return f;
}
function renderAec() { const old = $('aec'); if (old) old.replaceWith(aecCard()); }
function render() {
  const r = $('rack'); r.innerHTML = '';
  const top = el('div', 'row'); top.style.cssText = 'justify-content:flex-end;margin-bottom:6px';
  const dry = el('div', 'seg'); dry.appendChild(el('span', '', 'DRY'));
  for (const [v, name] of [[false, 'Off'], [true, 'On']]) { const b = el('button', S.dry === v ? 'on' : '', name); tap(b, () => { S.dry = v; post({ type: 'dry', on: v }); save(); render(); }); dry.appendChild(b); }
  top.appendChild(dry); r.appendChild(top);
  r.appendChild(el('div', 'port', 'IN · MIC'));
  let ci = 0;
  r.appendChild(link(-1, ci++, true));
  r.appendChild(aecCard());
  S.chain.forEach((c, i) => { r.appendChild(link(i, ci++)); r.appendChild(card(c, i)); });
  r.appendChild(link(S.chain.length, ci++));
  r.appendChild(el('div', 'port', S.monitor === 'speaker' ? 'OUT · SPEAKER (MONO)' : S.monitor === 'phones' ? 'OUT · HEADPHONES' : 'OUT · OFF'));
  r.appendChild(el('div', 'note', 'Drag ⋮⋮ to reorder · the blue light bypasses an effect · ▾ presets · + on a cable adds an effect there · double-tap a knob for its default'));
}
function changed(structure) { sendChain(); save(); if (structure) render(); }

// drag a card by its grip; the cable it would land on lights up
function dragger(grip, f, c) {
  let id = null, y0 = 0, target = null;
  grip.addEventListener('pointerdown', (e) => { id = e.pointerId; grip.setPointerCapture(id); y0 = e.clientY; f.classList.add('drag'); e.preventDefault(); });
  grip.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    f.style.transform = `translateY(${e.clientY - y0}px)`;
    const links = [...document.querySelectorAll('.link[data-at]')].filter((l) => +l.dataset.at >= 0);
    let best = null, bd = 1e9;
    for (const l of links) { const r = l.getBoundingClientRect(), d = Math.abs(r.top + r.height / 2 - e.clientY); if (d < bd) { bd = d; best = l; } }
    links.forEach((l) => l.classList.toggle('drop', l === best));
    target = best ? +best.dataset.at : null;
    const r = f.getBoundingClientRect();
    if (e.clientY < 80) window.scrollBy(0, -12); else if (e.clientY > window.innerHeight - 40) window.scrollBy(0, 12);
    void r;
  });
  const end = (e) => {
    if (e.pointerId !== id) return;
    id = null; f.classList.remove('drag'); f.style.transform = '';
    const from = S.chain.indexOf(c);
    if (target !== null && Math.abs(e.clientY - y0) > 8) {
      let to = target > from ? target - 1 : target;
      if (to !== from) { S.chain.splice(from, 1); S.chain.splice(to, 0, c); changed(true); return; }
    }
    document.querySelectorAll('.link.drop').forEach((l) => l.classList.remove('drop'));
  };
  grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
}

// ---------- top bar ----------
function paintTop() {
  $('play').textContent = A.running ? '■' : '▶';
  $('play').classList.toggle('on', A.running);
  $('play').setAttribute('aria-label', A.running ? 'Stop' : 'Start');
  $('bypass').classList.toggle('on', A.bypass);
  $('cut').classList.toggle('on', A.cut);
  if ($('lowcpu')) $('lowcpu').classList.toggle('on', !!S.lowcpu);
  document.body.classList.toggle('running', A.running && !A.cut);
  for (const b of $('monitor').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === S.monitor);
}
tap($('play'), () => (A.running ? stop() : start()));
tap($('bypass'), () => { A.bypass = !A.bypass; post({ type: 'bypass', on: A.bypass }); paintTop(); });
tap($('cut'), () => { A.cut = !A.cut; post({ type: 'cut', on: A.cut }); if (!A.cut) status(''); paintTop(); });
for (const b of $('monitor').querySelectorAll('button')) tap(b, () => {
  const was = S.monitor; S.monitor = b.dataset.v; sendMon(); remic(); save(); paintTop(); render();
  if (A.running) { if (S.monitor === 'none') status(OUT_OFF); else if (was === 'none') status(''); }
});
$('lowcut').appendChild(knob(['lowcut', 'LOW CUT', 0, 1, 0, 'lin', ''], () => S.lowcut || 0,
  (v) => { S.lowcut = v; post({ type: 'lowcut', hz: lowcutHz() }); save(); },
  '#3ec6e0', () => { const hz = lowcutHz(); return hz ? Math.round(hz) + ' Hz' : 'Off'; }));
tap($('measure'), measure);
tap($('about'), () => {
  const p = $('aboutp');
  p.innerHTML = `<div style="max-width:320px;padding:20px;text-align:center;line-height:1.5">
    <div style="font-weight:750;letter-spacing:.14em;font-size:15px">VECTOR RACK</div>
    <div style="font:500 11px var(--mono);color:#8d8c84;margin-bottom:12px">version ${VERSION}</div>
    <div>by <b>David M. Berry</b></div>
    <div style="color:#a7acb8;font-size:12px;margin-top:10px">A live effects rack for the microphone, played back through the speaker or headphones, with an echo canceller that subtracts what the rack is playing from what the mic hears. The reverb, plate, hall and delay come from <a style="color:#d9aa3f" href="https://github.com/vector-lab-tools/abliterator">Abliterator</a>.</div>
    <div style="color:#8d8c84;font-size:11px;margin-top:10px">GPL-3.0-or-later · <a style="color:#d9aa3f" href="https://github.com/dmberry/vector-rack">source</a></div>
    <div class="webonly" style="margin-top:16px;font:700 9px var(--mono);letter-spacing:.12em;color:#6f7a99">IPHONE AUDIO SESSION</div>
    <div class="seg webonly" id="sess" style="margin-top:6px"><span>SESSION</span><button data-v="auto">Auto</button><button data-v="record">Play+Rec</button><button data-v="reroute">Reroute</button></div>
    <div class="webonly" style="color:#8d8c84;font-size:11px;margin-top:6px">If there is no sound from the loudspeaker: play the Test Tone; try Output: Media element; try another Session. Each change restarts the audio.</div>
    <div class="seg webonly" id="outp" style="margin-top:8px"><span>OUTPUT</span><button data-v="direct">Direct</button><button data-v="element">Media element</button></div>
    <div><button class="btn" id="tonebtn" style="margin-top:8px">TEST TONE · 440 Hz</button></div>
    <div style="margin-top:16px;font:700 9px var(--mono);letter-spacing:.12em;color:#6f7a99">PROCESSING</div>
    <div><button class="btn" id="lowcpu" style="margin-top:6px">LOW CPU</button></div>
    <div style="color:#8d8c84;font-size:11px;margin-top:6px">Simpler modulated delays and a 40 ms echo canceller, for older phones.</div>
    <div id="afacts" style="font:500 10px var(--mono);color:#a7acb8;margin-top:10px;text-align:left;white-space:pre-wrap"></div>
    <button class="btn" style="margin-top:16px" id="aboutx">CLOSE</button></div>`;
  p.classList.add('open');
  tap($('aboutx'), () => p.classList.remove('open'));
  const paintSess = () => { for (const b of $('sess').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === S.session); };
  for (const b of $('sess').querySelectorAll('button')) tap(b, async () => { S.session = b.dataset.v; save(); paintSess(); if (A.running) { await stop(); await start(); } facts(); });
  paintSess();
  if (NATIVE) p.querySelectorAll('.webonly').forEach((e) => { e.style.display = 'none'; });
  const paintOut = () => { for (const b of $('outp').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === (S.out || 'direct')); };
  for (const b of $('outp').querySelectorAll('button')) tap(b, async () => { S.out = b.dataset.v; save(); paintOut(); if (A.running) { await stop(); await start(); } facts(); });
  paintOut();
  tap($('lowcpu'), () => { S.lowcpu = !S.lowcpu; post({ type: 'lowcpu', on: S.lowcpu }); save(); paintTop(); });
  paintTop();
  tap($('tonebtn'), () => { if (!A.running) { status('Tap ▶ first, then Test Tone.'); return; } post({ type: 'tone' }); });
  const facts = () => {
    const as = navigator.audioSession, c = A.ctx, tr = A.stream && A.stream.getAudioTracks()[0], st = tr && tr.getSettings ? tr.getSettings() : {};
    $('afacts').textContent = [
      `audioSession: ${as ? as.type + (as.state ? ' · ' + as.state : '') : 'not supported'}`,
      `context: ${c ? c.state + ' · ' + c.sampleRate + ' Hz' : 'not started'}`,
      c ? `baseLatency ${c.baseLatency !== undefined ? (c.baseLatency * 1000).toFixed(1) + ' ms' : '—'} · outputLatency ${c.outputLatency ? (c.outputLatency * 1000).toFixed(1) + ' ms' : '—'}` : '',
      tr ? `mic: echoCancellation ${st.echoCancellation} · ${st.sampleRate || '?'} Hz · latency ${st.latency !== undefined ? (st.latency * 1000).toFixed(1) + ' ms' : '—'}` : '',
      navigator.userAgent.match(/OS [\d_]+/) ? 'iOS ' + navigator.userAgent.match(/OS ([\d_]+)/)[1].replace(/_/g, '.') : '',
    ].filter(Boolean).join('\n');
  };
  facts();
});
// the tuner mutes the rack's output while it is open, as a pedal tuner does
tap($('tune'), () => {
  if (!A.running) { status('Start the rack first, then TUNE.'); return; }
  post({ type: 'cut', on: true });
  A.closeTuner = openTuner({ ctx: A.ctx, source: A.src, overlay: $('tuner'), onClose: () => { A.closeTuner = null; post({ type: 'cut', on: A.cut }); } });
});

if (NATIVE) { $('tune').hidden = true; if (S.aec.engine === 'safari') S.aec.engine = 'rack'; }
buildMeters(); render(); paintTop(); requestAnimationFrame(frame);
window.__vr = { S, A, render, TYPES };
