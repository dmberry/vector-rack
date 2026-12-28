// Vector Rack touch test: headless Chrome emulating an iPhone, driven by Input.dispatchTouchEvent over the DevTools protocol.
// Run from the project root: node test/touch.mjs
// env: PORT (server, default 8460) · ONLY=2,8 (run some cases) · TRACE=1 (pointer-event trace on failure) · RADIUS (touch radius, default 2) · GRIPX (case 8)
// Starts its own python3 http.server and Chrome, prints PASS/FAIL per case, exits 1 on any failure.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = +(process.env.PORT || 8460);
const DBG = 9600 + Math.floor(Math.random() * 300);
const URL_ = `http://127.0.0.1:${PORT}/index.html`;
const SHOT = path.join(ROOT, '_tmp', 'touch-final.png');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: ROOT, stdio: 'ignore' });
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-touch-'));
const chrome = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required',
  '--user-data-dir=' + prof, '--remote-debugging-port=' + DBG, '--window-size=390,844', 'about:blank'], { stdio: 'ignore' });
function cleanup() {
  try { chrome.kill('SIGKILL'); } catch {}
  try { server.kill('SIGTERM'); } catch {}
  try { fs.rmSync(prof, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

// ---------- CDP ----------
let ws, msgId = 0;
const pending = {};
const errors = [];
async function connect() {
  for (let i = 0; i < 80 && !ws; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${DBG}/json`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
    } catch { await sleep(150); }
  }
  if (!ws) throw new Error('Chrome did not open a debugging port');
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending[d.id]) { pending[d.id](d); delete pending[d.id]; return; }
    if (d.method === 'Runtime.exceptionThrown') { const e = d.params.exceptionDetails; errors.push('EXCEPTION: ' + ((e.exception && e.exception.description) || e.text) + ' at ' + e.url + ':' + e.lineNumber); }
    if (d.method === 'Runtime.consoleAPICalled' && (d.params.type === 'error' || d.params.type === 'warning')) errors.push('CONSOLE.' + d.params.type + ': ' + d.params.args.map((a) => a.value !== undefined ? a.value : a.description).join(' '));
    if (d.method === 'Log.entryAdded' && (d.params.entry.level === 'error' || d.params.entry.level === 'warning')) errors.push('LOG.' + d.params.entry.level + ': ' + d.params.entry.text + ' ' + (d.params.entry.url || ''));
  };
  await new Promise((r) => { ws.onopen = r; });
}
const send = (method, params = {}) => new Promise((res, rej) => {
  const i = ++msgId;
  pending[i] = (d) => (d.error ? rej(new Error(method + ': ' + d.error.message)) : res(d.result));
  ws.send(JSON.stringify({ id: i, method, params }));
});
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text) + '\n  in: ' + expr.slice(0, 200));
  return r.result.value;
}
async function waitFor(expr, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await ev(expr)) return true; await sleep(50); }
  return false;
}

// ---------- touch ----------
const RADIUS = +(process.env.RADIUS ?? 2);
const pt = (x, y, id = 1) => (RADIUS ? { x, y, id, radiusX: RADIUS, radiusY: RADIUS, force: 1 } : { x, y, id });
const touch = (type, pts) => send('Input.dispatchTouchEvent', { type, touchPoints: pts });
async function tap(x, y) { await touch('touchStart', [pt(x, y)]); await sleep(30); await touch('touchEnd', []); await sleep(120); }
async function drag(x, y, dx, dy, steps = 8) {
  await touch('touchStart', [pt(x, y)]); await sleep(40);
  for (let i = 1; i <= steps; i++) { await touch('touchMove', [pt(x + dx * i / steps, y + dy * i / steps)]); await sleep(25); }
  await sleep(40); await touch('touchEnd', []); await sleep(150);
}
// centre of an element after scrolling it into view; expr is a JS expression yielding the element
async function at(expr, block = 'center') {
  const r = await ev(`(() => { const e = ${expr}; if (!e) return null; e.scrollIntoView({ block: '${block}', inline: 'center' }); const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, w: b.width, h: b.height }; })()`);
  if (!r) throw new Error('element not found: ' + expr);
  await sleep(80);
  return r;
}
async function tapEl(expr) { const r = await at(expr); await tap(r.x, r.y); return r; }

async function reset() {
  await ev(`localStorage.clear(); window.__old = 1; true`);
  await send('Page.reload', { ignoreCache: true });
  const ok = await waitFor(`!window.__old && document.readyState === 'complete' && !!window.__vr`, 8000);
  if (!ok) throw new Error('page did not load after reload');
  await ev(`window.scrollTo(0, 0); window.__log = []; for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'lostpointercapture']) document.addEventListener(t, (e) => { const g = e.target.closest ? e.target : e.target.parentElement; window.__log.push(t + ':' + (e.pointerType || '') + ':' + (g && g.className && typeof g.className === 'string' ? g.className.split(' ')[0] : g && g.tagName) + ':' + Math.round(e.clientY)); }, true); true`);
  await sleep(150);
}
// a compact trace of the pointer events since the last reset, for failure notes
async function trace() {
  const l = await ev('window.__log');
  const out = [];
  for (const x of l) { const [t, ...rest] = x.split(':'); const last = out[out.length - 1]; if (t === 'pointermove' && last && last.startsWith('pointermove')) { out[out.length - 1] = 'pointermove…:' + rest.join(':'); continue; } out.push(x); }
  return out.join(' | ');
}
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;

// ---------- cases ----------
const results = [];
async function run(name, fn) {
  if (ONLY && !ONLY.includes(name.split(' ')[0])) return;
  try { await reset(); const note = await fn(); results.push({ name, ok: true, note: note || '' }); }
  catch (e) { let t = ''; try { t = await trace(); } catch {} results.push({ name, ok: false, note: e.message + (process.env.TRACE && t ? '\n      events: ' + t : '') }); }
  const r = results[results.length - 1];
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${name}${r.note ? '  — ' + r.note : ''}`);
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
const FX = (i) => `document.querySelectorAll('.fx[data-id]')[${i}]`;
const S = (p) => ev(`JSON.parse(JSON.stringify(window.__vr.S${p}))`);

async function main() {
  await connect();
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  for (let i = 0; i < 40; i++) { try { await fetch(URL_); break; } catch { await sleep(150); } }
  await send('Page.navigate', { url: URL_ });
  await waitFor(`document.readyState === 'complete' && !!window.__vr`, 8000);
  await ev(`window.__ptr = []; true`);

  await run('1 play / stop', async () => {
    await tapEl(`document.getElementById('play')`);
    const on = await waitFor(`window.__vr.A.running === true`, 8000);
    const st = await ev(`document.getElementById('status').textContent`);
    expect(on, 'A.running did not become true within 8 s; status: "' + st + '"');
    await tapEl(`document.getElementById('play')`);
    const off = await waitFor(`window.__vr.A.running === false`, 3000);
    expect(off, 'second tap did not stop it');
    return 'started and stopped';
  });

  await run('2 knob drag (Plate Decay)', async () => {
    await ev(`window.__pt = null; document.addEventListener('pointerdown', (e) => { window.__pt = e.pointerType; }, { capture: true, once: true }); true`);
    const k = await at(`${FX(0)}.querySelector('.knob[data-key=decay]')`);
    const v0 = (await S('.chain[0].params')).decay, sy0 = await ev('window.scrollY');
    await drag(k.x, k.y, 0, -60, 10);
    const v1 = (await S('.chain[0].params')).decay, sy1 = await ev('window.scrollY');
    const ptype = await ev('window.__pt');
    expect(ptype === 'touch', 'pointerType was ' + ptype + ', not touch');
    expect(v1 > v0, `drag up did not increase decay (${v0} → ${v1})`);
    expect(sy1 === sy0, `page scrolled during drag up (${sy0} → ${sy1})`);
    const k2 = await ev(`(() => { const b = ${FX(0)}.querySelector('.knob[data-key=decay]').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
    await drag(k2.x, k2.y, 0, 60, 10);
    const v2 = (await S('.chain[0].params')).decay, sy2 = await ev('window.scrollY');
    expect(v2 < v1, `drag down did not decrease decay (${v1} → ${v2})`);
    expect(sy2 === sy0, `page scrolled during drag down (${sy0} → ${sy2})`);
    return `decay ${v0.toFixed(2)} → ${v1.toFixed(2)} → ${v2.toFixed(2)}, scrollY ${sy0}`;
  });

  await run('3 double-tap knob resets', async () => {
    const k = await at(`${FX(0)}.querySelector('.knob[data-key=decay]')`);
    await drag(k.x, k.y, 0, -50, 6);
    const moved = (await S('.chain[0].params')).decay;
    expect(Math.abs(moved - 2.5) > 0.1, 'setup drag did not move decay off its default (' + moved + ')');
    await touch('touchStart', [pt(k.x, k.y)]); await sleep(30); await touch('touchEnd', []);
    await sleep(120);
    await touch('touchStart', [pt(k.x, k.y)]); await sleep(30); await touch('touchEnd', []);
    await sleep(200);
    const v = (await S('.chain[0].params')).decay;
    expect(Math.abs(v - 2.5) < 1e-9, `decay is ${v} after double-tap, default 2.5 (was ${moved})`);
    return `${moved.toFixed(2)} → ${v}`;
  });

  await run('4 LED toggles effect', async () => {
    const id = await ev(`${FX(0)}.dataset.id`);
    const card = `document.querySelector('.fx[data-id="${id}"]')`;
    await tapEl(`${card}.querySelector('.led')`);
    const on1 = (await S('.chain[0]')).on, off1 = await ev(`${card}.classList.contains('off')`);
    expect(on1 === false && off1 === true, `after first tap on=${on1}, class off=${off1}`);
    await tapEl(`${card}.querySelector('.led')`);
    const on2 = (await S('.chain[0]')).on, off2 = await ev(`${card}.classList.contains('off')`);
    expect(on2 === true && off2 === false, `after second tap on=${on2}, class off=${off2}`);
  });

  await run('5 + on cable adds Hall', async () => {
    const n0 = await ev('window.__vr.S.chain.length');
    await tapEl(`document.querySelector('.link[data-at="1"] .plus')`);
    expect(await waitFor(`!!document.querySelector('.menu')`, 1500), 'no .menu appeared');
    await tapEl(`[...document.querySelectorAll('.menu button')].find((b) => b.querySelector('b').textContent === 'Hall')`);
    const ch = await S('.chain');
    expect(ch.length === n0 + 1, `chain length ${n0} → ${ch.length}`);
    expect(ch[1].type === 'hall', `chain[1] is ${ch[1].type}; order ${ch.map((c) => c.type).join(',')}`);
    expect(!(await ev(`!!document.querySelector('.menu')`)), 'menu still open');
    return ch.map((c) => c.type).join(' → ');
  });

  await run('6 ✕ removes a card', async () => {
    const ids0 = (await S('.chain')).map((c) => c.id);
    await tapEl(`${FX(1)}.querySelector('.x')`);
    const ch = await S('.chain');
    expect(ch.length === ids0.length - 1 && !ch.some((c) => c.id === ids0[1]), `chain ${ids0.length} → ${ch.length}`);
    expect(await ev(`document.querySelectorAll('.fx[data-id]').length`) === ch.length, 'card still in the DOM');
  });

  await run('7 ▾ preset menu applies a preset', async () => {
    const { PRESETS, TYPES } = await ev(`import('./presets.js').then((m) => ({ PRESETS: m.PRESETS, TYPES: JSON.parse(JSON.stringify(window.__vr.TYPES)) }))`);
    const p = PRESETS.plate[0];
    // since 0.1.2 the app applies a preset with Mix forced to 100% (app.js, the preset menu in card()), so mix is checked as 1
    const want = { ...Object.fromEntries(TYPES.plate.params.map((q) => [q[0], q[4]])), ...p.params, mix: 1 };
    await tapEl(`${FX(0)}.querySelector('.pre')`);
    expect(await waitFor(`!!document.querySelector('.menu')`, 1500), 'no .menu appeared');
    await tapEl(`[...document.querySelectorAll('.menu button')].find((b) => b.querySelector('b').textContent === ${JSON.stringify(p.name)})`);
    const got = (await S('.chain[0].params'));
    const bad = Object.keys(want).filter((k) => got[k] !== want[k]);
    expect(!bad.length, `params differ from preset "${p.name}": ` + bad.map((k) => `${k} ${got[k]}≠${want[k]}`).join(', '));
    return `"${p.name}" applied (preset mix ${p.params.mix}, app sets 1)`;
  });

  // touches the centre of the grip, where the ⋮⋮ glyph is drawn. GRIPX=n touches n px in from the grip's left edge instead.
  await run('8 drag card by grip reorders', async () => {
    const before = (await S('.chain')).map((c) => c.type);
    await at(`${FX(0)}.querySelector('.grip')`, 'start');
    // block:start leaves the grip under the sticky top bar; scroll so it sits just below the bar
    await ev(`(() => { const top = document.querySelector('.top').getBoundingClientRect().bottom; const b = ${FX(0)}.querySelector('.grip').getBoundingClientRect(); window.scrollBy(0, b.top - top - 20); return true; })()`);
    await sleep(100);
    const pos = await ev(`(() => { const c = (e) => { const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; }; const gr = ${FX(0)}.querySelector('.grip').getBoundingClientRect(); return { g: c(${FX(0)}.querySelector('.grip')), gl: gr.left, l: c(document.querySelector('.link[data-at="2"]')), vh: innerHeight }; })()`);
    const targetY = Math.min(pos.l.y, pos.vh - 45);
    const gx = process.env.GRIPX ? pos.gl + +process.env.GRIPX : pos.g.x;
    await drag(gx, pos.g.y, 0, targetY - pos.g.y, 14);
    const after = (await S('.chain')).map((c) => c.type);
    const down = (await ev('window.__log')).find((x) => x.startsWith('pointerdown'));
    expect(after.join() !== before.join(), `order unchanged: ${before.join(',')}; touch at (${gx.toFixed(0)}, ${pos.g.y.toFixed(0)}) went to ${down ? down.split(':')[2] : 'nothing'}`);
    expect(after.join() === [before[1], before[0]].join(), `order ${before.join(',')} → ${after.join(',')}, expected ${before[1]},${before[0]}`);
    return `${before.join(',')} → ${after.join(',')}`;
  });

  await run('9 seg + toggle buttons', async () => {
    await tapEl(`[...${FX(0)}.querySelectorAll('.seg.c button')].find((b) => b.textContent === '1980s')`);
    const col = (await S('.chain[0].params')).colour;
    expect(col === 1, `colour ${col}, expected 1`);
    const pp0 = (await S('.chain[1].params')).pingpong;
    await tapEl(`[...${FX(1)}.querySelectorAll('.tog')].find((b) => b.textContent === 'PING-PONG')`);
    const pp1 = (await S('.chain[1].params')).pingpong;
    expect(pp1 !== pp0 && (pp1 >= 0.5) !== (pp0 >= 0.5), `pingpong ${pp0} → ${pp1}`);
    return `colour 1, pingpong ${pp0} → ${pp1}`;
  });

  await run('10 top bar: BYPASS, CUT, Monitor, DRY', async () => {
    const has = (id) => ev(`document.getElementById('${id}').classList.contains('on')`);
    await tapEl(`document.getElementById('bypass')`); expect(await has('bypass'), 'BYPASS did not get .on');
    await tapEl(`document.getElementById('bypass')`); expect(!(await has('bypass')), 'BYPASS did not lose .on');
    await tapEl(`document.getElementById('cut')`); expect(await has('cut'), 'CUT did not get .on');
    await tapEl(`document.getElementById('cut')`); expect(!(await has('cut')), 'CUT did not lose .on');
    await tapEl(`document.querySelector('#monitor button[data-v=speaker]')`);
    expect((await S('.monitor')) === 'speaker', 'S.monitor is ' + (await S('.monitor')));
    await tapEl(`[...document.querySelectorAll('#rack > .row .seg button')].find((b) => b.textContent === 'On')`);
    expect((await S('.dry')) === true, 'DRY On: S.dry is ' + (await S('.dry')));
    await tapEl(`[...document.querySelectorAll('#rack > .row .seg button')].find((b) => b.textContent === 'Off')`);
    expect((await S('.dry')) === false, 'DRY Off: S.dry is ' + (await S('.dry')));
  });

  await run('11 ⓘ about panel', async () => {
    await tapEl(`document.getElementById('about')`);
    const open = await ev(`document.getElementById('aboutp').classList.contains('open')`);
    const txt = await ev(`document.getElementById('aboutp').textContent`);
    expect(open, '#aboutp has no class open');
    expect(txt.includes('David M. Berry'), '#aboutp text lacks "David M. Berry"');
    await tapEl(`document.getElementById('aboutx')`);
    const vis = await ev(`getComputedStyle(document.getElementById('aboutp')).display`);
    expect(vis === 'none', 'after CLOSE, #aboutp display is ' + vis);
  });

  await run('12 tap targets ≥ 30×28 CSS px', async () => {
    const small = await ev(`[...document.querySelectorAll('button, .knob, .grip, .led, .plus')].filter((e) => e.offsetParent !== null || getComputedStyle(e).position === 'fixed').map((e) => { const b = e.getBoundingClientRect(); return { sel: e.id ? '#' + e.id : (e.tagName.toLowerCase() + (e.className ? '.' + String(e.className).trim().split(/\\s+/).join('.') : '')), txt: (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 14), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }; }).filter((r) => r.w > 0 && (r.w < 30 || r.h < 28))`);
    const uniq = {};
    for (const s of small) { const k = s.sel + '|' + s.txt + '|' + s.w + '×' + s.h; uniq[k] = (uniq[k] || 0) + 1; }
    const lines = Object.entries(uniq).map(([k, n]) => { const [sel, txt, wh] = k.split('|'); return `${sel} "${txt}" ${wh}${n > 1 ? ' ×' + n : ''}`; });
    expect(!lines.length, lines.length + ' undersized: ' + lines.join('; '));
  });

  await ev(`window.scrollTo(0, 0); true`); await sleep(200);
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(path.dirname(SHOT), { recursive: true });
  fs.writeFileSync(SHOT, Buffer.from(s.data, 'base64'));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed · screenshot ${SHOT}`);
  console.log(errors.length ? 'Console errors / exceptions:\n  ' + [...new Set(errors)].join('\n  ') : 'Console errors / exceptions: none');
  return failed;
}

main().then((failed) => { cleanup(); process.exit(failed ? 1 : 0); }).catch((e) => { console.log('DRIVER ERROR', e); cleanup(); process.exit(2); });
