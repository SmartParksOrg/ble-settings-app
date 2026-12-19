// Browser check for the settings inputs and the one-tap apply flow.
//
// Drives the real pages in headless Chromium over the DevTools protocol with real key, mouse
// and touch events, on a desktop viewport or an emulated phone. It needs no npm packages:
// only Node 22+ (built-in WebSocket) and a Chromium binary. The composer runs as-is; the main
// page is loaded with the v8.0.1 schema and seeded device values, and the apply scenarios talk
// to a fake UART that answers reads through the app's own notification handler.
//
//   python3 -m http.server 8765 --bind 127.0.0.1 &
//   CHROME=/path/to/chrome node tests/browser-input-check.mjs http://127.0.0.1:8765
//   CHROME=/path/to/chrome node tests/browser-input-check.mjs http://127.0.0.1:8765 mobile
//   CHROME=/path/to/chrome node tests/browser-input-check.mjs http://127.0.0.1:8765 ios
//
// "ios" emulates an iPhone running Bluefy (user agent, touch, no manufacturerData filter
// support, no file downloads) and adds checks for the iOS-only paths: the device picker is
// opened without manufacturer data, exports open the share/copy dialog instead of a download,
// and the Scan card explains the picker. Desktop and mobile also check that exports still
// download through an anchor there. Every run also replays a status frame through the
// notification handler and checks that connecting sets the device time and location by itself.
//
// CHROME defaults to the Playwright Chromium under ~/.cache/ms-playwright. ONLY=index or
// ONLY=composer limits the run to one page; SCENARIO=name[,name] runs only those scenarios; VERBOSE=1 prints where a failed tap landed.
// Screenshots of the outcome dialog are written to the current directory. Exit code 1 = a
// check failed. The LP0 scenario reloads the main page with the 8.2.0 beta schema and a status
// that says firmware 8.1, and checks the panel, the card, the job reply, the state refresh and the
// station status; the new-logs scenario checks the Bluetooth transfer of unconfirmed records.
//
// The offline scenario serves the repository from a server of its own so it can stop answering
// (a link that is up but crawling) and close (no internet) for real; DevTools throttling does
// not reach service worker fetches. It checks that a cached app opens in under a few seconds
// in both states, that the built-in DFU files are cached in the background and usable offline,
// and that a deploy (new worker, new version.json) installs without downloading them again.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2];
const ios = process.argv[3] === 'ios';
const mobile = process.argv[3] === 'mobile' || ios;
const chrome = process.env.CHROME || join(process.env.HOME, '.cache/ms-playwright/chromium-1234/chrome-linux64/chrome');
const profile = mkdtempSync(join(tmpdir(), 'cdp-'));
const port = 9333 + Math.floor(Math.random() * 500);
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, '--no-sandbox', '--disable-gpu',
  `--user-data-dir=${profile}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const die = (code) => { try { proc.kill('SIGKILL'); } catch {} process.exit(code); };
setTimeout(() => { console.error('TIMEOUT'); die(2); }, 420000).unref();

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function browserWs() {
  for (let i = 0; i < 100; i += 1) {
    try { return (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; }
    catch { await sleep(100); }
  }
  throw new Error('chrome did not start');
}
const ws = new WebSocket(await browserWs());
await new Promise(r => { ws.onopen = r; });
let nextId = 1;
const pending = new Map();
const events = [];
ws.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  } else if (msg.method) {
    events.push(msg);
    if (msg.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }, msg.sessionId);
  }
};
function send(method, params = {}, sessionId) {
  const id = nextId++;
  ws.send(JSON.stringify({ id, method, params, sessionId }));
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}
const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
const cmd = (method, params) => send(method, params, sessionId);
await cmd('Page.enable');
await cmd('Runtime.enable');
if (mobile) {
  await cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await cmd('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await cmd('Emulation.setUserAgentOverride', { userAgent: ios
    ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Bluefy/3.9.3'
    : 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Mobile Safari/537.36' });
} else {
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
}
async function navigate(path) {
  events.length = 0;
  await cmd('Page.navigate', { url: path.startsWith('http') ? path : base + path });
  for (let i = 0; i < 200 && !events.some(e => e.method === 'Page.loadEventFired'); i += 1) await sleep(50);
}
async function waitFor(expression, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await evaluate(`Boolean(${expression})`)) return; await sleep(50); }
  throw new Error(`timed out waiting for ${expression}`);
}
async function key(keyName, code, vk) {
  const common = { key: keyName, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  await cmd('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...common });
  await cmd('Input.dispatchKeyEvent', { type: 'keyUp', ...common });
}
const keys = {
  backspace: () => key('Backspace', 'Backspace', 8),
  end: () => key('End', 'End', 35),
  type: async text => { for (const ch of text) { await cmd('Input.insertText', { text: ch }); await sleep(10); } },
};
const J = v => JSON.stringify(v);
const panelInput = k => `.panel-field[data-keys~=${J(k)}] input.panel-input`;
const panelToggle = k => `.panel-field[data-keys~=${J(k)}] .panel-toggle input`;
const q = sel => `document.querySelector(${J(sel)})`;

async function shot(name) {
  const { data } = await cmd('Page.captureScreenshot', { format: 'png' });
  const file = join(process.cwd(), `shot-${name}-${mobile ? 'mobile' : 'desktop'}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  console.log('screenshot', file);
}
// Focus the way a person does: a tap on mobile, a click on desktop. Returns activeElement === el.
async function focus(sel) {
  await evaluate(`(() => { const el = ${q(sel)}; if (!el) throw new Error('no element ' + ${J(sel)});
    let d = el.closest('details'); while (d) { d.open = true; d = d.parentElement && d.parentElement.closest('details'); }
    for (let a = el.parentElement; a; a = a.parentElement) { if (!a.classList) continue; Array.from(a.classList).filter(c => /collapsed/.test(c)).forEach(c => a.classList.remove(c)); if (a.tagName === 'DETAILS') a.open = true; }
    el.scrollIntoView({ block: 'center' }); })()`);
  const visible = await evaluate(`(() => { const r = ${q(sel)}.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= innerHeight; })()`);
  if (!visible) console.log('  (not in view before tap:', sel, await evaluate(`(() => { const r = ${q(sel)}.getBoundingClientRect(); return JSON.stringify({ top: r.top, bottom: r.bottom, h: r.height, w: r.width, innerHeight }); })()`), ')');
  await sleep(50);
  const rect = await evaluate(`(() => { const r = ${q(sel)}.getBoundingClientRect(); return { x: r.left + Math.min(r.width - 6, 30), y: r.top + r.height / 2 }; })()`);
  if (mobile) {
    await cmd('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rect.x, y: rect.y }] });
    await cmd('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
    await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  }
  await sleep(30);
  const hit = await evaluate(`(() => { const el = document.elementFromPoint(${rect.x}, ${rect.y}); return el ? (el.id || el.className || el.tagName) : null; })()`);
  const ok = await evaluate(`document.activeElement === ${q(sel)}`);
  if (!ok && process.env.VERBOSE) console.log('  (tap on', sel, 'hit', JSON.stringify(hit), 'active:', await evaluate(`document.activeElement.id || document.activeElement.tagName`), ')');
  if (!ok && process.env.VERBOSE && hit === 'toast') console.log('  (toast covering the tap:', await evaluate(`JSON.stringify({ text: document.getElementById('toast').innerText, visible: document.getElementById('toast').style.visibility, rect: document.getElementById('toast').getBoundingClientRect(), target: ${q(sel)}.getBoundingClientRect(), innerHeight })`), ')');
  return ok;
}
const state = (sel, key) => evaluate(`(() => { const el = ${q(sel)}; const row = el.closest('.panel-field');
  const setting = settingsData.settings[${J(key)}]; const hidden = document.getElementById('new-value-' + setting.id);
  const sw = document.querySelector('.panel-field-switch[data-keys~="ublox_send_interval"] input');
  const toggle = row && row.querySelector('.panel-toggle input');
  const unit = row && row.querySelector('select.panel-select');
  return { value: el.value, unit: unit ? unit.value : undefined, disabled: el.disabled, focused: document.activeElement === el, hiddenParent: Boolean(el.closest('.hidden')),
    committed: hidden ? hidden.value : null, reason: row ? row.querySelector('.panel-field-reason').textContent : '', scheduleSwitch: sw ? sw.checked : null,
    toggle: toggle ? toggle.checked : undefined }; })()`);
const blur = sel => evaluate(`${q(sel)}.blur()`).then(() => sleep(80));
const clickIfNot = (sel, wanted = true) => evaluate(`(() => { const el = ${q(sel)}; if (!el) throw new Error('no element ' + ${J(sel)}); if (el.checked !== ${wanted}) el.click(); return el.checked; })()`).then(() => sleep(40));

const results = [];
const check = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + JSON.stringify(detail)}`); };

async function loadPage(page) {
  await navigate(page);
  // The service worker installs on the first visit and the page reloads itself once the worker
  // takes control. Wait for that here: otherwise the reload lands in the middle of the first
  // scenario, or, once the page is marked connected, the deferred-reload toast covers the first
  // field on a phone viewport (the toast is centred on the screen).
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    const controlled = await evaluate(`Boolean(navigator.serviceWorker && navigator.serviceWorker.controller && typeof loadSettings === 'function' && document.getElementById('toast') && document.getElementById('toast').style.visibility !== 'visible')`).catch(() => false);
    if (controlled) break;
    await sleep(100);
  }
  if (page === '/index.html') {
    await waitFor(`typeof loadSettings === 'function' && document.getElementById('panels-list')`);
    const seeded = await evaluate(`loadSettings('settings/settings-v8.0.1.json').then(() => { document.body.classList.add('connected','has-status','has-settings'); displaySettings();
      const errors = []; Object.entries(settingsData.settings).forEach(([k, s]) => { if (s.conversion === 'byte_array') return; try { currentSettingValues.set(String(s.id), normalizeRenderableValue(s.default)); setInputValue(s.id, normalizeRenderableValue(s.default)); } catch (e) { errors.push(k + ': ' + e.message); } });
      document.querySelectorAll('.setting.disabled').forEach(row => row.classList.remove('disabled')); // rows enable once a device value arrived
      mountSettingsPanels(); return errors; })`);
    if (seeded.length) console.log('seeding device values raised errors:', seeded);
  } else {
    await waitFor(`document.getElementById('settings-dropdown') && document.getElementById('settings-dropdown').options.length`);
    await evaluate(`(async () => { const dd = document.getElementById('settings-dropdown');
      const option = Array.from(dd.options).find(o => /v8\\.0\\.1/.test(o.value)); dd.value = option.value; await loadSelectedFile();
      if (!settingsData) throw new Error('schema did not load'); return true; })()`);
  }
  await waitFor(q(panelInput('ublox_send_interval')));
  await clickIfNot('.panel-field-switch[data-keys~="ublox_send_interval"] input'); // Scheduled fixes: On (ensures 300 s)
}
const dayNight = async () => { await evaluate(`(() => { const r = document.querySelector('.panel-field-choice input[value="day-night"]'); if (!r.checked) r.click(); return r.checked; })()`); await sleep(40); };

async function fixInterval(tag) {
  const key = 'ublox_send_interval', sel = panelInput(key);
  const before = await state(sel, key);
  const focused = await focus(sel);
  await keys.end(); await keys.backspace();
  const cleared = await state(sel, key);
  await keys.type('10');
  const typed = await state(sel, key);
  await blur(sel);
  const blurred = await state(sel, key);
  check(`${tag} fix interval starts as 5 minutes and takes focus`, focused && before.value === '5' && before.unit === '60' && before.committed === '300', before);
  check(`${tag} fix interval: backspace keeps it editable, schedule stays on`, cleared.value === '' && !cleared.disabled && cleared.focused && cleared.scheduleSwitch === true && cleared.committed === '300', cleared);
  check(`${tag} fix interval: typing 10 commits 600 s`, typed.value === '10' && typed.committed === '600' && !typed.disabled && typed.scheduleSwitch === true, typed);
  check(`${tag} fix interval: after blur shows 10 minutes`, blurred.value === '10' && blurred.unit === '60' && blurred.committed === '600', blurred);
}
async function nightInterval(tag) {
  const key = 'ublox_send_interval_2', sel = panelInput(key);
  await dayNight();
  await clickIfNot(panelToggle(key));
  const before = await state(sel, key);
  const focused = await focus(sel);
  await keys.end(); await keys.backspace();
  const cleared = await state(sel, key);
  await keys.type('2');
  const typed = await state(sel, key);
  check(`${tag} night interval (0 = off) turns on as 1 hour and takes focus`, focused && before.value === '1' && before.unit === '3600' && before.committed === '3600', before);
  check(`${tag} night interval: backspace does not switch it off`, cleared.value === '' && !cleared.disabled && !cleared.hiddenParent && cleared.focused && cleared.toggle === true && cleared.committed === '3600', cleared);
  check(`${tag} night interval: typing 2 commits 7200 s`, typed.value === '2' && typed.committed === '7200' && typed.toggle === true, typed);
}
// VHF beacon preview (both pages): the strip follows the pulse settings, Play schedules one tone
// per pulse and burst, the lamp and playhead move, and folding the panel stops the sound.
async function vhfPreview(tag) {
  const row = '#panel-vhf .panel-field-vhf-preview';
  await evaluate(`(() => {
    window.__vhfAudio = { opens: 0, contexts: 0, closed: 0 };
    const ramp = AudioParam.prototype.linearRampToValueAtTime;
    AudioParam.prototype.linearRampToValueAtTime = function (value, time) { if (value > 0) window.__vhfAudio.opens += 1; return ramp.call(this, value, time); };
    const Ctx = window.AudioContext;
    window.AudioContext = class extends Ctx { constructor(...a) { super(...a); window.__vhfAudio.contexts += 1; }
      close() { window.__vhfAudio.closed += 1; return super.close(); } };
    document.getElementById('panel-vhf').open = true; })()`);
  const read = () => evaluate(`(() => { const r = ${q(row)}; return { pulses: r.querySelectorAll('.panel-vhf-pulse').length,
    summary: r.querySelector('.panel-vhf-summary').textContent, button: r.querySelector('.panel-vhf-play').textContent,
    axis: r.querySelector('.panel-vhf-axis').lastChild.textContent, status: r.querySelector('.panel-vhf-status').textContent,
    lamp: r.querySelector('.panel-vhf-lamp').classList.contains('is-on'), playhead: !r.querySelector('.panel-vhf-playhead').classList.contains('hidden'),
    audio: window.__vhfAudio }; })()`);
  const initial = await read();
  check(`${tag} VHF preview shows one default pulse and its timing`, initial.pulses === 1 && initial.summary === '1 pulse of 18 ms; every 2 seconds.' && initial.axis === '268 ms' && /Beacon is off/.test(initial.status), initial);

  const sel = panelInput('vhf_num_of_packets_per_burst');
  await focus(sel);
  await evaluate(`${q(sel)}.select()`);
  await keys.backspace();
  await keys.type('3');
  await blur(sel);
  const edited = await read();
  check(`${tag} VHF preview follows "Pulses per burst" = 3`, edited.pulses === 3 && edited.summary === '3 pulses of 18 ms, 250 ms apart (554 ms); every 2 seconds.' && edited.axis === '804 ms', edited);

  const tapped = await focus(`${row} .panel-vhf-play`);
  const playing = await read();
  let lampSeen = false, playheadSeen = false;
  for (let i = 0; i < 40 && !(lampSeen && playheadSeen); i += 1) {
    const s = await read(); lampSeen = lampSeen || s.lamp; playheadSeen = playheadSeen || s.playhead; await sleep(15);
  }
  // Every 2 s repeats 5 bursts (12 s of play at most): 3 pulses x 5 bursts = 15 tones.
  check(`${tag} VHF preview Play schedules a tone per pulse and burst`, playing.button === 'Stop' && playing.audio.contexts === 1 && playing.audio.opens === 15, { tapped, playing });
  check(`${tag} VHF preview animates the lamp and the playhead`, lampSeen && playheadSeen, { lampSeen, playheadSeen });
  await evaluate(`document.getElementById('panel-vhf').open = false`);
  await sleep(150);
  const folded = await read();
  check(`${tag} VHF preview stops when the panel is folded`, folded.button === 'Play' && folded.audio.closed === 1 && !folded.lamp, folded);
}
// GPS day timeline and hot/cold fixes (both pages): two folds under the Positioning summary,
// closed at first; the day draws one mark per fix and plays, the hot/cold fold names its seconds
// and the retry count, and active tracking takes the hot/cold fold away.
async function gpsViews(tag) {
  const fold = name => `#panel-positioning details.panel-viz[data-viz="${name}"]`;
  await evaluate(`document.getElementById('panel-positioning').open = true`);
  const read = () => evaluate(`(() => { const day = ${q(fold('day'))}, fix = ${q(fold('fix'))}; const hidden = n => n.classList.contains('hidden');
    return { count: document.querySelector('#panel-positioning .panel-viz-count').textContent,
      dayOpen: day.open, fixOpen: fix.open, dayHidden: hidden(day), fixHidden: hidden(fix),
      hot: day.querySelectorAll('.panel-viz-fix-hot').length, cold: day.querySelectorAll('.panel-viz-fix-cold').length, read: day.querySelectorAll('.panel-viz-fix-read').length,
      playhead: Boolean(day.querySelector('.panel-viz-playhead')), play: day.querySelector('.panel-viz-play').textContent, now: day.querySelector('.panel-viz-now').textContent,
      dayWidth: day.querySelector('svg') ? day.querySelector('svg').getBoundingClientRect().width : 0, bodyWidth: day.querySelector('.panel-viz-body').getBoundingClientRect().width,
      fixText: fix.querySelector('.panel-viz-chart').textContent, tags: Array.from(fix.querySelectorAll('.panel-viz-tag')).map(n => n.textContent),
      chips: Array.from(fix.querySelectorAll('.panel-viz-chip')).map(n => n.textContent), seqPlay: fix.querySelector('.panel-viz-play').textContent }; })()`);
  const closed = await read();
  check(`${tag} GPS views: both folds start closed under a count of the day's fixes`, !closed.dayOpen && !closed.fixOpen && !closed.dayHidden && !closed.fixHidden && /^\d+ fixes a day, GPS on about /.test(closed.count), closed);

  await evaluate(`${q(fold('day'))}.open = true`);
  await sleep(150);
  const day = await read();
  // 5-minute interval, fixed schedule: a few hundred hot fixes; the single cold one is days back.
  check(`${tag} GPS views: the day draws a mark per fix and fits its fold`, day.hot > 200 && day.dayWidth > 200 && day.dayWidth <= day.bodyWidth + 1, day);
  await focus(`${fold('day')} .panel-viz-play`);
  await sleep(400);
  const playing = await read();
  check(`${tag} GPS views: Play moves a playhead and says what the GPS does`, playing.play === 'Stop' && playing.playhead && /^\d\d:\d\d  /.test(playing.now), playing);
  await evaluate(`${q(fold('day'))}.open = false`);
  await sleep(150);
  const stopped = await read();
  check(`${tag} GPS views: closing the fold stops the play`, stopped.play === 'Play 24 hours' && stopped.now === '', stopped);

  await evaluate(`${q(fold('fix'))}.open = true`);
  await sleep(150);
  const fix = await read();
  check(`${tag} GPS views: hot and cold bars carry their seconds, the cold reasons count retries + 1`,
    /35 s/.test(fix.fixText) && /15 s/.test(fix.fixText) && /limit 200 s/.test(fix.fixText) && /on 52 s/.test(fix.fixText) && /on 7 s/.test(fix.fixText)
    && fix.tags.includes('restart') && fix.tags.includes('5 failed hot fixes') && fix.chips.length === 8, fix);
  await focus(`${fold('fix')} .panel-viz-play`);
  await sleep(300);
  const first = await read();
  for (let i = 0; i < 100 && (await read()).seqPlay === 'Stop'; i += 1) await sleep(100);
  const done = await read();
  check(`${tag} GPS views: "Play: no sky" shows five failed hot fixes, a failed cold one, then fixes again`, first.chips.length >= 1 && first.chips.length < 8 && first.seqPlay === 'Stop'
    && done.chips.join('|') === '✗ Hot 31 s|✗ Hot 31 s|✗ Hot 31 s|✗ Hot 31 s|✗ Hot 31 s|✗ Cold 31 s|✓ Cold 52 s|✓ Hot 7 s', { first: first.chips, done: done.chips });

  await clickIfNot(panelToggle('ublox_active_tracking'));
  await evaluate(`${q(fold('day'))}.open = true`);
  await sleep(150);
  const active = await read();
  check(`${tag} GPS views: active tracking hides hot and cold fixes and draws position reads`, active.fixHidden && !active.dayHidden && active.count === 'The GPS stays on all day.' && active.read > 200 && active.hot === 0, active);
  await clickIfNot('.panel-field-switch[data-keys~="ublox_send_interval"] input', false);
  await sleep(100);
  const off = await read();
  check(`${tag} GPS views: no day without scheduled fixes`, off.dayHidden && off.count === '', off);
}
async function minSatellites(tag) {
  const key = 'ublox_min_satellites', sel = panelInput(key);
  await clickIfNot(panelToggle(key));
  const before = await state(sel, key);
  const focused = await focus(sel);
  await keys.end(); await keys.backspace();
  const cleared = await state(sel, key);
  await keys.type('4');
  const typed = await state(sel, key);
  check(`${tag} satellite check (number, 0 = off) is on as 3 and takes focus`, (focused || cleared.focused) && before.value === '3' && (before.committed === '3' || before.committed === null), before);
  check(`${tag} satellite check: backspace keeps it on and editable`, cleared.value === '' && !cleared.disabled && !cleared.hiddenParent && cleared.focused && cleared.toggle === true && (cleared.committed === '3' || cleared.committed === null), cleared);
  check(`${tag} satellite check: typing 4 commits 4`, typed.value === '4' && typed.committed === '4', typed);
}
async function coordinate(tag) {
  const key = 'gps_init_lat', sel = panelInput(key);
  const before = await state(sel, key);
  const focused = await focus(sel);
  await evaluate(`${q(sel)}.select()`);
  await keys.backspace();
  const cleared = await state(sel, key);
  await keys.type('-1.5');
  const typed = await state(sel, key);
  await blur(sel);
  const blurred = await state(sel, key);
  check(`${tag} initial latitude: clearing does not commit 0`, focused && cleared.value === '' && cleared.committed === before.committed, { before, cleared });
  check(`${tag} initial latitude: -1.5 commits -15000000 and reformats on blur`, typed.committed === '-15000000' && blurred.value === '-1.5000000', { typed, blurred });
}
async function utcHour(tag) {
  const key = 'ublox_interval1_start', sel = panelInput(key);
  await dayNight();
  const before = await state(sel, key);
  const focused = await focus(sel);
  await evaluate(`${q(sel)}.select()`);
  await keys.backspace();
  const cleared = await state(sel, key);
  await keys.type('25');
  const typed = await state(sel, key);
  await blur(sel);
  const blurred = await state(sel, key);
  check(`${tag} day window start: clearing keeps the hour, 25 clamps to 23 on blur`, focused && !before.disabled && cleared.committed === before.committed && typed.committed === '23' && blurred.value === '23', { before, cleared, typed, blurred });
}
// A fake UART: remembers setting writes and answers single-setting reads with a real port-3
// record through handleNotifications, so apply runs through the app's own decode path.
// Addresses listed in window.__stubborn keep their old value (a mismatch).
const FAKE_DEVICE = `(() => { window.__writes = []; window.__device = new Map(); window.__stubborn = window.__stubborn || new Set();
  rxCharacteristic = { writeValueWithResponse: async buffer => { const bytes = new Uint8Array(buffer); window.__writes.push(Array.from(bytes));
    if (bytes[0] === 0x03) { const addr = (bytes[1] << 8) | bytes[2]; if (!window.__stubborn.has(addr)) { const [, setting] = getById(addr); window.__device.set(addr, bytesToSetting(setting, bytes.slice(4, 4 + bytes[3]))); } }
    if (bytes[0] === 0x20 && bytes[1] === 0xA8) { const addr = (bytes[3] << 8) | bytes[4]; const [key, setting] = getById(addr);
      const value = window.__device.has(addr) ? window.__device.get(addr) : currentSettingValues.get(String(setting.id));
      const record = [0x03, ...encodeProtocolRecord(setting, settingToBytes(key, setting, value))];
      setTimeout(() => handleNotifications({ target: { value: new DataView(new Uint8Array(record).buffer) } }), 20); } } };
  return true; })()`;
const barState = () => evaluate(`({ hidden: document.getElementById('pending-changes-bar').classList.contains('hidden'), text: document.getElementById('pending-changes-text').textContent,
  applying: document.getElementById('pending-changes-bar').classList.contains('applying'), applyDisabled: document.getElementById('pending-changes-apply').disabled,
  reviewLabel: document.getElementById('pending-changes-review').textContent, applyLabel: document.getElementById('pending-changes-apply').textContent,
  draft: settingsDraft.size, dialogHidden: document.getElementById('import-preview-overlay').classList.contains('hidden'), toast: document.getElementById('toast').innerText,
  toastVisible: document.getElementById('toast').style.visibility === 'visible' })`);
async function applyFlow(tag) {
  await evaluate(FAKE_DEVICE);
  const key = 'ublox_send_interval', sel = panelInput(key);
  await focus(sel); await keys.end(); await keys.backspace(); await keys.type('10'); await blur(sel);
  const before = await barState();
  await focus('#pending-changes-apply');
  const seen = new Set(); let after;
  for (let i = 0; i < 300; i += 1) { after = await barState(); seen.add(after.text); if (after.hidden && !after.applying) break; await sleep(10); }
  const device = await evaluate(`({ value: currentSettingValues.get(String(settingsData.settings.ublox_send_interval.id)), writes: window.__writes.map(w => w.slice(0, 2)), listShown: document.getElementById('interval-num-' + settingsData.settings.ublox_send_interval.id).value, panelShown: ${q(sel)}.value })`);
  check(`${tag} apply: one pending change, Apply enabled, Review offered`, !before.hidden && before.draft === 1 && !before.applyDisabled && before.applyLabel === 'Apply' && before.reviewLabel === 'Review' && before.dialogHidden, before);
  check(`${tag} apply: one tap writes, reads back, shows progress in the bar`, [...seen].some(t => /Applying 1 of 1/.test(t)) && device.writes.some(w => w[0] === 3) && device.writes.some(w => w[0] === 0x20 && w[1] === 0xA8), { seen: [...seen], writes: device.writes });
  check(`${tag} apply: success ends with a toast, no dialog, bar gone, device value 600`, after.hidden && after.draft === 0 && after.dialogHidden && after.toastVisible && /1 change confirmed/.test(after.toast) && String(device.value) === '600' && device.listShown === '10' && device.panelShown === '10', { after, device });
}
async function applyMismatch(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { window.__stubborn.add(parseInt(settingsData.settings.ublox_send_interval_2.id, 16)); return true; })()`);
  await dayNight();
  await clickIfNot(panelToggle('ublox_send_interval_2'));
  const before = await barState();
  await focus('#pending-changes-apply');
  let after;
  for (let i = 0; i < 400; i += 1) { after = await barState(); if (!after.applying && !after.dialogHidden) break; await sleep(10); }
  const dialog = await evaluate(`({ text: document.getElementById('import-preview-progress-text').textContent, tags: Array.from(document.querySelectorAll('#import-preview-rows .import-preview-change-tag')).map(t => t.textContent), closeEnabled: !document.getElementById('import-preview-cancel').disabled, closeLabel: document.getElementById('import-preview-cancel').textContent })`);
  await shot('outcome-dialog');
  await focus('#import-preview-cancel');
  await sleep(50);
  const closed = await barState();
  check(`${tag} apply with a stubborn device: the outcome dialog opens by itself`, before.draft >= 2 && !after.dialogHidden && /not applied/.test(dialog.text) && dialog.tags.includes('device kept old value') && dialog.tags.includes('confirmed') && dialog.closeEnabled, { before, after, dialog });
  check(`${tag} apply with a stubborn device: after Close the kept edit stays pending`, closed.dialogHidden && !closed.hidden && closed.draft === 1 && /1 pending change/.test(closed.text), closed);
}

// Import preview: every change has a checkbox; an unticked change is left out of the write, the
// Import button counts what is left, and "Select all changes" clears or restores the selection.
async function importSelect(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { discardPendingChanges(); const file = new File([JSON.stringify({ status_send_interval: 7200, rejoin_interval: 7200, lr_adr: 5 })], 'profile.json', { type: 'application/json' });
    const dt = new DataTransfer(); dt.items.add(file); const input = document.getElementById('import-file'); input.files = dt.files; importFromJson(); return true; })()`);
  await waitFor(`!document.getElementById('import-preview-overlay').classList.contains('hidden') && document.querySelector('#import-preview-rows input[data-key]')`);
  const read = () => evaluate(`({ boxes: Array.from(document.querySelectorAll('#import-preview-rows input[data-key]')).map(b => b.dataset.key + ':' + b.checked),
    tags: Array.from(document.querySelectorAll('#import-preview-rows .import-preview-change-tag')).map(t => t.textContent),
    confirm: document.getElementById('import-preview-confirm').textContent, disabled: document.getElementById('import-preview-confirm').disabled,
    selectAllShown: !document.getElementById('import-preview-select-all-label').classList.contains('hidden'), all: document.getElementById('import-preview-select-all').checked })`);
  const initial = await read();
  await focus('#import-preview-rows input[data-key="rejoin_interval"]');
  await sleep(60);
  const one = await read();
  const oneIndeterminate = await evaluate(`document.getElementById('import-preview-select-all').indeterminate`);
  await focus('#import-preview-select-all'); // partly ticked: a tap selects every change
  await sleep(60);
  const all = await read();
  await focus('#import-preview-select-all'); // all ticked: a tap clears them
  await sleep(60);
  const none = await read();
  await focus('#import-preview-select-all');
  await sleep(60);
  await focus('#import-preview-rows input[data-key="rejoin_interval"]');
  await sleep(60);
  await focus('#import-preview-confirm');
  const addr = k => `parseInt(settingsData.settings.${k}.id, 16)`;
  await waitFor(`window.__writes.filter(w => w[0] === 0x03).length >= 2 && /complete|confirmed/i.test(document.getElementById('import-preview-progress-text').textContent + document.getElementById('toast').innerText)`, 15000).catch(() => null);
  await sleep(300);
  const written = await evaluate(`(() => { const a = window.__writes.filter(w => w[0] === 0x03).map(w => (w[1] << 8) | w[2]);
    return { status: a.includes(${addr('status_send_interval')}), rejoin: a.includes(${addr('rejoin_interval')}), adr: a.includes(${addr('lr_adr')}), count: a.length }; })()`);
  check(`${tag} import preview: every change is ticked by default and Import names no count`, initial.boxes.length === 3 && initial.boxes.every(b => b.endsWith(':true')) && initial.confirm === 'Import' && !initial.disabled && initial.selectAllShown && initial.all, initial);
  check(`${tag} import preview: unticking a change marks it skipped and Import counts the rest`, one.boxes.includes('rejoin_interval:false') && one.tags.filter(t => t === 'skipped').length === 1 && one.confirm === 'Import 2 of 3' && !one.all && oneIndeterminate, { one, oneIndeterminate });
  check(`${tag} import preview: Select all changes selects every change from a partial pick, then clears them`, none.boxes.every(b => b.endsWith(':false')) && none.disabled && all.boxes.every(b => b.endsWith(':true')) && all.confirm === 'Import' && !all.disabled, { none, all });
  check(`${tag} import preview: an unticked change is not written, the others are`, written.status && written.adr && !written.rejoin && written.count === 2, written);
}

// tracker_type and ble_adv travel with a profile like every other setting (they were left out
// until 2026-11-27). An import that would switch Bluetooth advertising off starts unticked and
// says why, because the collar cannot be reached over Bluetooth afterwards.
async function importBleAdv(tag) {
  await evaluate(FAKE_DEVICE);
  const exported = await evaluate(`(() => { discardPendingChanges(); const keep = saveTextFileCompat; let json = null;
    saveTextFileCompat = (name, contents) => { json = contents; };
    try { exportToJson({ includeCredentials: true }); } finally { saveTextFileCompat = keep; }
    const p = JSON.parse(json || '{}'); return { tracker: p.tracker_type, adv: p.ble_adv }; })()`);
  check(`${tag} export: tracker_type and ble_adv are in the file, typed`, exported.tracker === 0 && exported.adv === true, exported);
  const open = profile => evaluate(`(() => { const file = new File([${JSON.stringify(JSON.stringify(profile))}], 'profile.json', { type: 'application/json' });
    const dt = new DataTransfer(); dt.items.add(file); const input = document.getElementById('import-file'); input.files = dt.files; importFromJson(); return true; })()`);
  await open({ tracker_type: 2, ble_adv: false, status_send_interval: 7200 });
  await waitFor(`!document.getElementById('import-preview-overlay').classList.contains('hidden') && document.querySelector('#import-preview-rows input[data-key]')`);
  const preview = await evaluate(`({ boxes: Array.from(document.querySelectorAll('#import-preview-rows input[data-key]')).map(b => b.dataset.key + ':' + b.checked),
    warning: (document.querySelector('#import-preview-rows .import-preview-warning') || {}).textContent || '',
    warnedRow: (document.querySelector('#import-preview-rows .import-preview-warning')?.closest('tr').querySelector('input[data-key]') || {}).dataset?.key,
    confirm: document.getElementById('import-preview-confirm').textContent })`);
  check(`${tag} import preview: switching ble_adv off starts unticked with a warning, tracker_type is ticked`,
    preview.boxes.includes('ble_adv:false') && preview.boxes.includes('tracker_type:true') && preview.boxes.includes('status_send_interval:true')
    && /Bluetooth off/.test(preview.warning) && preview.warnedRow === 'ble_adv' && preview.confirm === 'Import 2 of 3', preview);
  await focus('#import-preview-confirm');
  const addr = k => `parseInt(settingsData.settings.${k}.id, 16)`;
  await waitFor(`window.__writes.filter(w => w[0] === 0x03).length >= 2 && /complete|confirmed/i.test(document.getElementById('import-preview-progress-text').textContent + document.getElementById('toast').innerText)`, 15000).catch(() => null);
  await sleep(300);
  const written = await evaluate(`(() => { const a = window.__writes.filter(w => w[0] === 0x03).map(w => (w[1] << 8) | w[2]);
    return { tracker: a.includes(${addr('tracker_type')}), adv: a.includes(${addr('ble_adv')}), status: a.includes(${addr('status_send_interval')}), count: a.length }; })()`);
  check(`${tag} import: tracker_type is written, the unticked ble_adv is not`, written.tracker && written.status && !written.adv && written.count === 2, written);
  await evaluate(`(() => { const c = document.getElementById('import-preview-cancel'); if (c && !document.getElementById('import-preview-overlay').classList.contains('hidden')) c.click(); return true; })()`);
  await sleep(200);
  // Switching advertising on carries no warning and is ticked like any other change.
  await evaluate(`(() => { const s = settingsData.settings.ble_adv; currentSettingValues.set(String(s.id), false); return true; })()`);
  await open({ ble_adv: true });
  await waitFor(`!document.getElementById('import-preview-overlay').classList.contains('hidden') && document.querySelector('#import-preview-rows input[data-key="ble_adv"]')`);
  const on = await evaluate(`({ box: document.querySelector('#import-preview-rows input[data-key="ble_adv"]').checked, warning: !!document.querySelector('#import-preview-rows .import-preview-warning') })`);
  check(`${tag} import preview: switching ble_adv on is ticked and carries no warning`, on.box && !on.warning, on);
  await evaluate(`(() => { document.getElementById('import-preview-cancel').click(); const s = settingsData.settings.ble_adv; currentSettingValues.set(String(s.id), true); return true; })()`);
  await sleep(200);
}

// Switching ble_adv off from the settings list asks first: Cancel writes nothing and keeps the
// edit pending, the confirm writes it.
async function bleAdvOff(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { discardPendingChanges(); lastConnectedDeviceName = 'SP05TEST'; document.getElementById('toast').innerText = '';
    const s = settingsData.settings.ble_adv; currentSettingValues.set(String(s.id), true); setInputValue(s.id, 'false'); __onInputChanged(s.id); return true; })()`);
  await sleep(100);
  const hidden = () => evaluate(`document.getElementById('ble-adv-off-confirm-overlay').classList.contains('hidden')`);
  const writes = () => evaluate(`window.__writes.filter(w => w[0] === 0x03).map(w => (w[1] << 8) | w[2])`);
  await focus('#pending-changes-apply');
  await waitFor(`!document.getElementById('ble-adv-off-confirm-overlay').classList.contains('hidden')`);
  const asked = { text: await evaluate(`document.getElementById('ble-adv-off-confirm-text').textContent`), writes: (await writes()).length };
  await focus('#ble-adv-off-cancel');
  await sleep(150);
  const cancelled = { hidden: await hidden(), writes: (await writes()).length, draft: await evaluate(`settingsDraft.size`), toast: await evaluate(`document.getElementById('toast').innerText`) };
  check(`${tag} ble_adv off: Apply asks first, naming the collar, before any write`, asked.writes === 0 && /SP05TEST stops advertising/.test(asked.text) && /downlink/.test(asked.text), asked);
  check(`${tag} ble_adv off: Cancel writes nothing and keeps the change pending`, cancelled.hidden && cancelled.writes === 0 && cancelled.draft === 1 && /Nothing was written/.test(cancelled.toast), cancelled);
  await focus('#pending-changes-apply');
  await waitFor(`!document.getElementById('ble-adv-off-confirm-overlay').classList.contains('hidden')`);
  await focus('#ble-adv-off-confirm');
  const addr = await evaluate(`parseInt(settingsData.settings.ble_adv.id, 16)`);
  await waitFor(`settingsDraft.size === 0 && window.__writes.some(w => w[0] === 0x03)`, 15000).catch(() => null);
  const done = { writes: await writes(), draft: await evaluate(`settingsDraft.size`), value: await evaluate(`currentSettingValues.get(String(settingsData.settings.ble_adv.id))`) };
  check(`${tag} ble_adv off: the confirm writes it and the device reads back off`, done.writes.includes(addr) && done.draft === 0 && done.value === false, done);
  // Back on: no question.
  await evaluate(`(() => { window.__writes = []; const s = settingsData.settings.ble_adv; setInputValue(s.id, 'true'); __onInputChanged(s.id); return true; })()`);
  await sleep(100);
  await focus('#pending-changes-apply');
  await waitFor(`settingsDraft.size === 0 && window.__writes.some(w => w[0] === 0x03)`, 15000).catch(() => null);
  const on = { hidden: await hidden(), value: await evaluate(`currentSettingValues.get(String(settingsData.settings.ble_adv.id))`) };
  check(`${tag} ble_adv on: written without a question`, on.hidden && on.value === true, on);
}

// Switching CMDQ on makes the collar drop the connection for its first scan (as long as the
// search interval). Apply asks first and writes nothing on Cancel; on confirm the other changes
// are written first and CMDQ last, and the disconnect that follows opens a CMDQ-specific
// overlay that says when the collar can be reached again instead of "Connection lost".
async function cmdqEnable(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { discardPendingChanges(); lastConnectedDeviceName = 'SP05TEST'; window.__cmdqAddr = parseInt(settingsData.settings.cmdq_enabled.id, 16);
    const original = rxCharacteristic.writeValueWithResponse; let gone = false;
    rxCharacteristic.writeValueWithResponse = async buffer => { if (gone) throw new Error('GATT Server is disconnected');
      const bytes = new Uint8Array(buffer); await original(buffer);
      if (bytes[0] === 0x03 && ((bytes[1] << 8) | bytes[2]) === window.__cmdqAddr) { gone = true; setTimeout(() => onDisconnected(), 40); } };
    const set = (k, v) => { const s = settingsData.settings[k]; setInputValue(s.id, v); __onInputChanged(s.id); };
    set('cmdq_enabled', 'true'); set('cmdq_search_interval', '180'); set('status_send_interval', '7200'); return true; })()`);
  await sleep(100);
  const warning = await evaluate(`(document.querySelector('.panel-field[data-keys~="cmdq_enabled"] .panel-field-warning') || {}).textContent || ''`);
  const writes03 = () => evaluate(`window.__writes.filter(w => w[0] === 0x03).map(w => (w[1] << 8) | w[2])`);
  await focus('#pending-changes-apply');
  await waitFor(`!document.getElementById('cmdq-enable-confirm-overlay').classList.contains('hidden')`);
  const asked = await evaluate(`({ text: document.getElementById('cmdq-enable-confirm-text').textContent, confirm: document.getElementById('cmdq-enable-confirm').textContent, writes: window.__writes.filter(w => w[0] === 0x03).length })`);
  await shot('cmdq-confirm');
  await focus('#cmdq-enable-cancel');
  await sleep(150);
  const cancelled = await evaluate(`({ hidden: document.getElementById('cmdq-enable-confirm-overlay').classList.contains('hidden'), writes: window.__writes.filter(w => w[0] === 0x03).length, draft: settingsDraft.size, toast: document.getElementById('toast').innerText })`);
  check(`${tag} CMDQ on: the panel warning quotes the search interval`, /up to 3 minutes/.test(warning) && /disconnects this app/.test(warning), { warning });
  check(`${tag} CMDQ on: Apply asks first, quoting the search interval and the other changes, before any write`, asked.writes === 0 && /SP05TEST drops this Bluetooth connection/.test(asked.text) && /up to 3 minutes/.test(asked.text) && /reconnect after about \d/.test(asked.text) && /other 2 changes are written first/.test(asked.text) && asked.confirm === 'Switch on and disconnect', asked);
  check(`${tag} CMDQ on: Cancel writes nothing and keeps the changes pending`, cancelled.hidden && cancelled.writes === 0 && cancelled.draft === 3 && /Nothing was written/.test(cancelled.toast), cancelled);
  await evaluate(`(() => { document.getElementById('toast').innerText = ''; return true; })()`);
  await focus('#pending-changes-apply');
  await waitFor(`!document.getElementById('cmdq-enable-confirm-overlay').classList.contains('hidden')`);
  await focus('#cmdq-enable-confirm');
  await waitFor(`!document.getElementById('ble-reconnect-overlay').classList.contains('hidden')`, 15000);
  await sleep(300);
  const order = await writes03();
  const after = await evaluate(`({ title: document.getElementById('ble-reconnect-title').textContent, text: document.getElementById('ble-reconnect-text').textContent,
    outcomeHidden: document.getElementById('import-preview-overlay').classList.contains('hidden'), toast: document.getElementById('toast').innerText, connected: document.body.classList.contains('connected') })`);
  await shot('cmdq-disconnected');
  check(`${tag} CMDQ on: the other changes are written first and CMDQ last`, order.length === 3 && order[2] === await evaluate(`window.__cmdqAddr`), order);
  check(`${tag} CMDQ on: the disconnect opens a CMDQ overlay that says when to reconnect, not an error`, !after.connected && after.title === 'Disconnected for a CMDQ scan' && /up to 3 minutes/.test(after.text) && /Reconnect after about \d/.test(after.text) && after.outcomeHidden && !/discarded|sent/.test(after.toast), after);
  // A later, unrelated disconnect gets the usual overlay again.
  await evaluate(`(() => { setBleReconnectOverlayVisible(false); document.body.classList.add('connected'); onDisconnected(); return true; })()`);
  const later = await evaluate(`({ title: document.getElementById('ble-reconnect-title').textContent, text: document.getElementById('ble-reconnect-text').textContent })`);
  check(`${tag} CMDQ on: the next disconnect is reported as a lost connection again`, later.title === 'Connection lost' && /Lost connection to SP05TEST/.test(later.text), later);
}

// A card taller than the screen (log download results on a phone, a long import list on a short
// landscape screen) must scroll inside its overlay: the top of the card stays reachable, a swipe
// brings the buttons into view, and a tap on them closes the overlay.
async function overlayScroll(tag) {
  const width = mobile ? 390 : 1280, height = 520;
  await cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
  const tapAt = async (x, y) => {
    if (mobile) {
      await cmd('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cmd('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await cmd('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await cmd('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
    await sleep(80);
  };
  // A finger dragged up the screen on a phone, the mouse wheel on desktop.
  const swipeUp = async () => {
    for (let n = 0; n < 4; n += 1) {
      if (mobile) {
        const x = width / 2;
        await cmd('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: height - 60 }] });
        for (let y = height - 80; y >= 60; y -= 20) await cmd('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
        await cmd('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await cmd('Input.dispatchMouseEvent', { type: 'mouseWheel', x: width / 2, y: height / 2, deltaX: 0, deltaY: 400 });
      }
      await sleep(120);
    }
  };
  const rectOf = sel => evaluate(`(() => { const r = ${q(sel)}.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, x: r.left + r.width / 2, y: r.top + r.height / 2, innerHeight }; })()`);
  try {
    // Log download results with a long message.
    await evaluate(`(() => { showFlashLogSuccess('SP05TEST_logs.bin'); const m = document.getElementById('flash-log-overlay-message');
      m.innerHTML += Array.from({ length: 30 }, (_, i) => '<br>Record block ' + (i + 1) + ': confirmed').join(''); return true; })()`);
    await sleep(100);
    const opened = await evaluate(`(() => { const o = document.getElementById('flash-log-overlay'); const card = o.querySelector('.dfu-waiting-card');
      return { hidden: o.classList.contains('hidden'), scrollable: o.scrollHeight > o.clientHeight + 20, cardTop: card.getBoundingClientRect().top, titleTop: document.getElementById('flash-log-overlay-title').getBoundingClientRect().top }; })()`);
    await shot('overlay-long-top');
    await swipeUp();
    await sleep(300);
    const ok = await rectOf('#flash-log-ok');
    if (process.env.VERBOSE) console.log('  (after swipe scrollTop', await evaluate(`document.getElementById('flash-log-overlay').scrollTop`), ')');
    await shot('overlay-long-bottom');
    await tapAt(ok.x, ok.y);
    const closed = await evaluate(`document.getElementById('flash-log-overlay').classList.contains('hidden')`);
    check(`${tag} overlay taller than the screen: it scrolls and the top of the card is reachable`, !opened.hidden && opened.scrollable && opened.cardTop >= 0 && opened.titleTop >= 0, opened);
    check(`${tag} overlay taller than the screen: a swipe brings OK into view and a tap on it closes the overlay`, ok.top >= 0 && ok.bottom <= ok.innerHeight && closed, { ok, closed });

    // A confirm card shows its buttons when the screen is tall enough: nothing to scroll.
    await evaluate(`(() => { setRebootConfirmVisible(true); return true; })()`);
    await sleep(80);
    const reboot = await evaluate(`(() => { const o = document.getElementById('reboot-confirm-overlay'); const r = document.getElementById('reboot-cancel').getBoundingClientRect();
      const card = o.querySelector('.dfu-waiting-card').getBoundingClientRect();
      return { scrollable: o.scrollHeight > o.clientHeight, inView: r.top >= 0 && r.bottom <= innerHeight, centred: Math.abs((card.top + card.bottom) / 2 - innerHeight / 2) < 30 }; })()`);
    await evaluate(`(() => { setRebootConfirmVisible(false); return true; })()`);
    check(`${tag} a short overlay card stays centred and needs no scrolling`, !reboot.scrollable && reboot.inView && reboot.centred, reboot);

    // Import preview with many changes on a short screen: the footer stays on screen.
    await evaluate(FAKE_DEVICE);
    await evaluate(`(() => { discardPendingChanges(); const keys = ['status_send_interval', 'rejoin_interval', 'lr_adr', 'ublox_send_interval', 'ublox_fix_timeout'].filter(k => settingsData.settings[k]);
      const data = {}; keys.forEach(k => { const s = settingsData.settings[k]; data[k] = s.conversion === 'bool' ? !s.default : (Number(s.default) || 0) + 60; });
      const file = new File([JSON.stringify(data)], 'profile.json', { type: 'application/json' });
      const dt = new DataTransfer(); dt.items.add(file); const input = document.getElementById('import-file'); input.files = dt.files; importFromJson(); return true; })()`);
    await waitFor(`!document.getElementById('import-preview-overlay').classList.contains('hidden') && document.querySelector('#import-preview-rows input[data-key]')`);
    await sleep(100);
    let cancel = await rectOf('#import-preview-cancel');
    if (cancel.bottom > cancel.innerHeight) { await swipeUp(); await sleep(300); cancel = await rectOf('#import-preview-cancel'); }
    await shot('overlay-import-short');
    if (process.env.VERBOSE) console.log('  (at cancel:', await evaluate(`(() => { const e = document.elementFromPoint(${cancel.x}, ${cancel.y}); return e && (e.id || e.className || e.tagName); })()`), ')');
    await tapAt(cancel.x, cancel.y);
    const importClosed = await evaluate(`document.getElementById('import-preview-overlay').classList.contains('hidden')`);
    check(`${tag} import preview on a short screen: Cancel is reachable and closes the dialog`, cancel.top >= 0 && cancel.bottom <= cancel.innerHeight && importClosed, { cancel, importClosed });
  } finally {
    await cmd('Emulation.setDeviceMetricsOverride', mobile ? { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } : { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  }
}

// Connecting must set the collar's time and location without a button press: the first status
// frame of a connection triggers a geolocation lookup and a 0xAF command, the confirmation
// shows a toast and refreshes the status, and the manual button stays in the Actions card.
async function autoLocationTime(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { window.__geoCalls = 0;
    Object.defineProperty(navigator, 'geolocation', { configurable: true, value: { getCurrentPosition: (ok) => { window.__geoCalls += 1; setTimeout(() => ok({ coords: { latitude: 52.5, longitude: 4.25 } }), 20); } } });
    device = { name: 'SP05TEST', gatt: { connected: true } }; autoLoaded = false; lrUpdateMode = false; firmwareV5Mode = false;
    // port 4 status frame: reset, errors, battery, operation, temp, uptime, acc x/y/z, hw 1.8, fw 8.0, hw type 5 + fw type 5, charge, features
    handleNotifications({ target: { value: new DataView(new Uint8Array([4, 0, 0, 0, 0, 100, 0, 128, 3, 128, 128, 128, 0x18, 0x80, 0x55, 0, 0]).buffer) } }); return true; })()`);
  await waitFor(`window.__writes.some(w => w[0] === 0x20 && w[1] === 0xAF)`);
  const sent = await evaluate(`(() => { const w = window.__writes.find(w => w[0] === 0x20 && w[1] === 0xAF); const view = new DataView(new Uint8Array(w.slice(3)).buffer);
    return { geoCalls: window.__geoCalls, length: w[2], lon: view.getInt32(0, true) / 1e7, lat: view.getInt32(4, true) / 1e7, ageSeconds: Math.abs(Date.now() / 1000 - view.getInt32(8, true)), statusRequests: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xA4).length }; })()`);
  await evaluate(`(() => { handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xF3, 2, 0xAF, 0x01]).buffer) } }); return true; })()`);
  await sleep(150);
  const after = await evaluate(`({ toast: document.getElementById('toast').innerText, toastVisible: document.getElementById('toast').style.visibility === 'visible',
    statusRequests: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xA4).length, button: Array.from(document.querySelectorAll('#main-commands button')).map(b => b.textContent).includes('Set location & time'), geoCalls: window.__geoCalls })`);
  // The refresh reports a charger at 5.3 V (charge byte 3: 5000 mV + 3 * 100 mV).
  await evaluate(`(() => { handleNotifications({ target: { value: new DataView(new Uint8Array([4, 0, 0, 0, 0, 100, 0, 128, 3, 128, 128, 128, 0x18, 0x80, 0x55, 3, 0]).buffer) } }); return true; })()`);
  await sleep(150);
  const again = await evaluate(`({ geoCalls: window.__geoCalls, sets: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xAF).length,
    charge: (document.querySelector('#status-message .icon.charging') || {}).parentElement?.textContent || '' })`);
  check(`${tag} connecting sends the phone position and the current time without a button press`, sent.geoCalls === 1 && sent.length === 12 && sent.lat === 52.5 && sent.lon === 4.25 && sent.ageSeconds < 60 && sent.statusRequests === 0, sent);
  check(`${tag} the device's confirmation shows a toast, refreshes the status, and the button stays`, after.toastVisible && /time and location updated/.test(after.toast) && after.statusRequests === 1 && after.button, after);
  check(`${tag} a later status refresh does not send the time and location again`, again.geoCalls === 1 && again.sets === 1, again);
  check(`${tag} the status card shows the charger voltage while charging`, again.charge.trim() === 'charging 5.3 V', again);
}

// The Actions card offers "Send satellite buffer now" only while the collar reports Iridium
// sending on (a pending edit does not count: the firmware drops the command while it is off)
// and its modem detected, sends 20 C6 00, and ignores a second tap while the first send is
// still cooling down. The modem is set to detected directly here; satelliteModemCheck covers it.
async function satelliteSend(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { resetSatelliteModem(); updateSatelliteModemFromStatus({ sat_support: 1, sat_try: 0, ver_hw_type: 9 }); return true; })()`);
  const state = () => evaluate(`(() => { const b = document.getElementById('send-satellite-buffer-button');
    return { shown: Boolean(b), disabled: b ? b.disabled : null, sends: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xC6) }; })()`);
  const id = await evaluate(`settingsData.settings.satellite_enabled.id`);
  await evaluate(`(() => { updateSettingDisplay(${J(id)}, false); return true; })()`);
  const off = await state();
  await evaluate(`(() => { settingsDraft.set('satellite_enabled', { id: ${J(id)}, value: true, valid: true, deviceValue: false }); setInputValue(${J(id)}, true); displayMainCommands(); return true; })()`);
  const pending = await state();
  await evaluate(`(() => { updateSettingDisplay(${J(id)}, true); return true; })()`);
  const on = await state();
  await evaluate(`(() => { document.getElementById('toast').innerText = ''; document.getElementById('send-satellite-buffer-button').click(); return true; })()`);
  await sleep(100);
  const sent = { ...(await state()), toast: await evaluate(`document.getElementById('toast').innerText`) };
  await evaluate(`(() => { sendSatelliteBuffer(); return true; })()`);
  await sleep(100);
  const again = await state();
  await evaluate(`(() => { clearTimeout(satelliteSendCooldownTimer); satelliteSendCooldownUntil = 0; updateSettingDisplay(${J(id)}, false); return true; })()`);
  const offAgain = await state();
  check(`${tag} actions: no satellite send button while the collar reports satellite off, also with the switch turned on as a pending edit`, !off.shown && !pending.shown, { off, pending });
  check(`${tag} actions: the satellite send button appears once the collar reports satellite on, sends 20 C6 00 and says so`, on.shown && !on.disabled && sent.sends.length === 1 && JSON.stringify(sent.sends[0]) === JSON.stringify([0x20, 0xC6, 0]) && sent.disabled && /Satellite send started/.test(sent.toast), { on, sent });
  check(`${tag} actions: a second tap during the cooldown sends nothing, and the button goes when satellite is off again`, again.sends.length === 1 && !offAgain.shown, { again, offAgain });
  await evaluate(`(() => { resetSatelliteModem(); renderSatelliteModemViews(); return true; })()`);
}

// The satellite modem as a FreeEdge reports it (status byte 15 bit 0): "not tested" while
// satellite is off, a modem test with status polls once the collar reports satellite switched
// on, "detected" when a poll shows the bit (the send button replaces the test button), "not
// found" when no poll does, a re-test from Actions, and no modem claims on a CollarEdge.
async function satelliteModemCheck(tag) {
  await evaluate(FAKE_DEVICE);
  const id = await evaluate(`settingsData.settings.satellite_enabled.id`);
  const status = (hwFwType, features) => `(() => { handleNotifications({ target: { value: new DataView(new Uint8Array([4, 0, 0, 0, 0, 100, 0, 128, 3, 128, 128, 128, 0x18, 0x80, ${hwFwType}, 3, ${features}]).buffer) } }); return true; })()`;
  const view = () => evaluate(`(() => { const line = document.querySelector('#panel-satellite .panel-field-status');
    return { panelShown: Boolean(line) && !line.classList.contains('hidden'), panel: line ? line.querySelector('.panel-status-text').textContent : '', tone: line ? line.querySelector('.panel-status-text').dataset.tone : '',
      card: (document.getElementById('satellite-modem-status') || {}).textContent || null,
      test: (document.getElementById('test-satellite-modem-button') || {}).textContent || null, testDisabled: Boolean(document.getElementById('test-satellite-modem-button')?.disabled),
      send: Boolean(document.getElementById('send-satellite-buffer-button')), checking: satelliteModem.checking,
      statusRequests: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xA4).length, toast: document.getElementById('toast').innerText }; })()`);
  await evaluate(`(() => { resetSatelliteModem(); SATELLITE_MODEM_CHECK_DELAYS_MS = [150, 300, 450]; updateSettingDisplay(${J(id)}, false); return true; })()`);
  await evaluate(status('0x99', 0));
  await sleep(100);
  const untested = await view();
  // The device reports satellite on (as after Apply): the modem test starts and the app polls the status.
  await evaluate(`(() => { window.__writes.length = 0; updateSettingDisplay(${J(id)}, true); return true; })()`);
  const testing = await view();
  await sleep(200);
  await evaluate(status('0x99', 0x21)); // modem answered; the last send took 2 attempts
  await sleep(100);
  const detected = await view();
  // Not found: satellite off and on again with a collar whose modem never answers.
  await evaluate(`(() => { resetSatelliteModem(); window.__writes.length = 0; updateSettingDisplay(${J(id)}, false); return true; })()`);
  await evaluate(status('0x99', 0));
  await evaluate(`(() => { updateSettingDisplay(${J(id)}, true); return true; })()`);
  await sleep(450 + 4000 + 300);
  const notFound = await view();
  await evaluate(`(() => { window.__writes.length = 0; document.getElementById('test-satellite-modem-button').click(); return true; })()`);
  await sleep(100);
  const retest = { ...(await view()), rewrite: await evaluate(`window.__writes.some(w => w[0] === 0x03 && w[w.length - 1] === 1)`) };
  // A collar type without a satellite port.
  await evaluate(`(() => { resetSatelliteModem(); return true; })()`);
  await evaluate(status('0x88', 0));
  await sleep(100);
  const collaredge = await view();
  await evaluate(`(() => { resetSatelliteModem(); SATELLITE_MODEM_CHECK_DELAYS_MS = [12000, 25000, 45000]; updateSettingDisplay(${J(id)}, false); return true; })()`);
  await evaluate(status('0x55', 0)); // back to the status the other scenarios start from
  await evaluate(`(() => { resetSatelliteModem(); renderSatelliteModemViews(); return true; })()`);
  check(`${tag} satellite modem: with satellite off a FreeEdge reads "not tested", in the panel and the Status card, with no send or test button`, untested.panelShown && /^Not tested/.test(untested.panel) && untested.card === 'not tested' && !untested.send && !untested.test, untested);
  check(`${tag} satellite modem: the device reporting satellite switched on starts the modem test`, testing.checking && /^Testing/.test(testing.panel) && testing.card === 'testing…' && testing.testDisabled, testing);
  check(`${tag} satellite modem: a status poll with the modem bit ends the test as detected, names the attempts, and offers the send button`, detected.statusRequests >= 1 && !detected.checking && /^Detected/.test(detected.panel) && /attempt 2/.test(detected.panel) && detected.tone === 'ok' && detected.card === 'detected' && detected.send && !detected.test && /Satellite modem detected/.test(detected.toast), detected);
  check(`${tag} satellite modem: without the bit after every poll it reads "not found" and offers a re-test instead of the send button`, notFound.statusRequests === 3 && !notFound.checking && /^Not found/.test(notFound.panel) && notFound.tone === 'warn' && notFound.card === 'not found' && !notFound.send && notFound.test === 'Test satellite modem' && /did not answer/.test(notFound.toast), notFound);
  check(`${tag} satellite modem: "Test satellite modem" writes satellite_enabled again and starts a new test`, retest.rewrite && retest.checking && retest.testDisabled, retest);
  check(`${tag} satellite modem: a CollarEdge gets no modem line in the Status card and the panel says it has no satellite port`, collaredge.card === null && /no satellite modem port/.test(collaredge.panel) && !collaredge.test && !collaredge.send, collaredge);
}

async function listInterval(tag, page) {
  const id = await evaluate(`settingsData.settings.ublox_send_interval.id`);
  if (page !== '/index.html') await evaluate(`(() => { const s = settingsData.settings.ublox_send_interval; includeSetting(s); setInputValue(s.id, '300'); __onInputChanged(s.id); return true; })()`);
  await evaluate(`(() => { const s = document.getElementById('settings-search'); if (s) { s.value = 'ublox_send_interval'; s.dispatchEvent(new Event('input')); } return true; })()`);
  const sel = `#interval-num-${id}`;
  const read = () => evaluate(`({ shown: ${q(sel)}.value, hidden: document.getElementById('new-value-${id}').value, error: document.getElementById('input-error-${id}').innerText, scheduleSwitch: document.querySelector('.panel-field-switch[data-keys~="ublox_send_interval"] input').checked })`);
  const focused = await focus(sel);
  await keys.end(); await keys.backspace();
  const cleared = await read();
  await keys.type('7');
  const typed = await read();
  check(`${tag} settings list interval: empty field is invalid, not 0`, focused && cleared.hidden === '' && /number/i.test(cleared.error), { focused, ...cleared });
  check(`${tag} settings list interval: typing 7 commits 420 s`, typed.hidden === '420' && typed.scheduleSwitch === true, typed);
}

// Records how a file would leave the page: anchor downloads are stubbed so nothing is written,
// the device picker is stubbed so Scan can be exercised without Bluetooth.
const SAVE_PROBE = `(() => { window.__downloads = []; window.__pickers = [];
  HTMLAnchorElement.prototype.click = function () { window.__downloads.push({ name: this.download, href: String(this.href).slice(0, 5) }); };
  navigator.bluetooth = { requestDevice: async options => { window.__pickers.push(JSON.parse(JSON.stringify(options)));
    const error = new Error('User cancelled the requestDevice() chooser.'); error.name = 'NotFoundError'; throw error; } };
  return true; })()`;
const dialogState = () => evaluate(`(() => { const o = document.getElementById('save-file-overlay'); if (!o) return { present: false };
  return { present: true, hidden: o.classList.contains('hidden'), title: o.querySelector('#save-file-title').textContent, text: o.querySelector('#save-file-text').textContent,
    contents: o.querySelector('#save-file-contents').value.slice(0, 40), shareHidden: o.querySelector('#save-file-share').classList.contains('hidden') }; })()`);
async function exportPath(tag, page) {
  await evaluate(SAVE_PROBE);
  if (page === '/index.html') {
    await evaluate(`(() => { discardPendingChanges(); return true; })()`); // export refuses while edits are pending
    await evaluate(`exportToJson()`);
  } else {
    await evaluate(`(() => { const s = settingsData.settings.ublox_send_interval; includeSetting(s); setInputValue(s.id, '300'); __onInputChanged(s.id); exportToJson('probe.json'); return true; })()`);
  }
  await sleep(100);
  const downloads = await evaluate(`window.__downloads`);
  const dialog = await dialogState();
  if (ios) {
    check(`${tag} export on iOS opens the save dialog with the JSON, no download`, downloads.length === 0 && dialog.present && !dialog.hidden && /\.json$/.test(dialog.title) && dialog.contents.startsWith('{') && /copy/i.test(dialog.text), { downloads, dialog });
    await focus('#save-file-close');
    const closed = await dialogState();
    check(`${tag} export on iOS: Close hides the dialog`, closed.hidden, closed);
  } else {
    check(`${tag} export downloads a .json through an anchor`, downloads.length === 1 && /\.json$/.test(downloads[0].name) && downloads[0].href === 'blob:' && !(dialog.present && !dialog.hidden), { downloads, dialog });
  }
}
async function scanPicker(tag) {
  await evaluate(SAVE_PROBE);
  // Headless Chromium on Linux has no navigator.bluetooth at load; recompute the note with the stub in place.
  await evaluate(`(() => { initBrowserSupportNote(); document.body.classList.remove('connected'); document.getElementById('device-name-filter').value = ''; return true; })()`);
  await focus('#connect-button');
  await sleep(150);
  await evaluate(`(() => { document.getElementById('device-name-filter').value = 'SP05, SP06'; return true; })()`);
  await focus('#connect-button');
  await sleep(150);
  const pickers = await evaluate(`window.__pickers`);
  const note = await evaluate(`(() => { const n = document.getElementById('browser-support-note'); return { hidden: n.classList.contains('hidden'), info: n.classList.contains('info'), text: n.textContent }; })()`);
  const hasManufacturer = p => Array.isArray(p.filters) && p.filters.some(f => f.manufacturerData);
  if (ios) {
    check(`${tag} Scan on iOS: no name filter opens the picker for all devices, without manufacturer data`, pickers.length === 2 && pickers[0].acceptAllDevices === true && !pickers[0].filters && Array.isArray(pickers[0].optionalServices), pickers);
    check(`${tag} Scan on iOS: name prefixes become plain namePrefix filters`, pickers.length === 2 && !hasManufacturer(pickers[1]) && JSON.stringify(pickers[1].filters) === JSON.stringify([{ namePrefix: 'SP05' }, { namePrefix: 'SP06' }]), pickers);
    check(`${tag} Scan card on iOS explains the picker`, !note.hidden && note.info && /nearby Bluetooth device/.test(note.text) && /Zephyr/.test(note.text), note);
  } else {
    check(`${tag} Scan keeps the manufacturer-data filter`, pickers.length === 2 && hasManufacturer(pickers[0]) && hasManufacturer(pickers[1]) && pickers[1].filters.length === 2 && pickers[1].filters[0].namePrefix === 'SP05', pickers);
    check(`${tag} Scan card shows no browser note with Web Bluetooth present`, note.hidden, note);
  }
}
// The Features card: motion-triggered GPS has its own row that follows the panel switch, and
// schedule starts are shown in local time rather than UTC.
async function featuresCard(tag) {
  const card = () => evaluate(`(() => { renderFeatures(); return Array.from(document.querySelectorAll('#features-list .feature-item')).map(el => ({
    name: el.querySelector('.feature-name').textContent, status: el.querySelector('.feature-status').textContent, enabled: el.classList.contains('enabled'),
    detail: Array.from(el.querySelectorAll('.feature-detail span')).map(sp => sp.textContent) })); })()`);
  const row = (rows, name) => rows.find(r => r.name === name);
  const before = await card();
  await clickIfNot(panelToggle('enable_motion_trig_gps'));
  await sleep(60);
  const motionOn = await card();
  await dayNight();
  const sel = panelInput('ublox_interval1_start');
  await focus(sel); await evaluate(`${q(sel)}.select()`); await keys.backspace(); await keys.type('6'); await blur(sel);
  const local = await card();
  const expectedLocal = await evaluate(`formatLocalTimeValueFromUtcHour(6)`);
  await evaluate(`(() => { const sw = document.querySelector('.panel-field-switch[data-keys~="ublox_send_interval"] input'); if (sw.checked) sw.click(); return true; })()`);
  await sleep(60);
  const scheduleOff = await card();
  check(`${tag} features: motion-triggered GPS row exists and starts disabled`, row(before, 'Motion-triggered GPS') && !row(before, 'Motion-triggered GPS').enabled && row(before, 'Motion-triggered GPS').status === 'Disabled', before);
  check(`${tag} features: the row follows the panel switch and explains the behaviour`, row(motionOn, 'Motion-triggered GPS').enabled && /still|movement/.test(row(motionOn, 'Motion-triggered GPS').detail.join(' ')), row(motionOn, 'Motion-triggered GPS'));
  check(`${tag} features: schedule starts are shown in local time`, row(local, 'Ublox GPS').detail.some(d => d.startsWith(expectedLocal + '-')) && row(local, 'Ublox GPS').detail.some(d => /local time/.test(d)) && !row(local, 'Ublox GPS').detail.some(d => /UTC/.test(d)), { expectedLocal, detail: row(local, 'Ublox GPS').detail });
  check(`${tag} features: with the schedule off the motion row says it has no effect`, row(scheduleOff, 'Motion-triggered GPS').enabled && row(scheduleOff, 'Motion-triggered GPS').detail.some(d => /No effect while scheduled/.test(d)) && !row(scheduleOff, 'Ublox GPS').enabled, row(scheduleOff, 'Motion-triggered GPS'));
  // iOS names a collar after the Zephyr GATT name it cached; the device card and log file
  // names use the collar's device_name setting instead, and fall back to the browser's name.
  const named = await evaluate(`(() => { const saved = device; device = { name: 'Zephyr' };
    const id = settingsData.settings.device_name.id; const before = currentSettingValues.get(String(id));
    updateSettingDisplay(id, 'SP051307\\u0000'); const shown = document.getElementById('sticky-status-name').textContent; const file = getCollarDisplayName();
    updateSettingDisplay(id, ''); const fallback = getCollarDisplayName();
    if (before !== undefined) updateSettingDisplay(id, before); else currentSettingValues.delete(String(id));
    device = saved; return { shown, file, fallback }; })()`);
  check(`${tag} device card: the collar's device_name replaces a Zephyr name from iOS`, named.shown === 'SP051307' && named.file === 'SP051307' && named.fallback === 'Zephyr', named);

  // LoRaWAN row: first in the card, region and data rate (SF format with the Custom profile, the
  // profile otherwise), status interval only while the status port is in lr_send_flag, rejoin.
  const setValue = (k, v) => `(() => { const s = settingsData.settings[${J(k)}]; setInputValue(s.id, ${J(String(v))}); return true; })()`;
  await evaluate(setValue('lr_region', 1));
  await evaluate(setValue('lr_adr_profile', 3));
  await evaluate(setValue('lr_adr', 5));
  await evaluate(setValue('status_send_interval', 3600));
  await evaluate(setValue('rejoin_interval', 7200));
  await evaluate(setValue('lr_send_flag', 0xFFFFFFFF));
  const lora = await card();
  await evaluate(setValue('lr_region', 3));
  await evaluate(setValue('lr_adr', 0));
  const loraUs = await card();
  await evaluate(setValue('lr_adr_profile', 1));
  await evaluate(`(() => { const s = settingsData.settings.lr_send_flag; setInputValue(s.id, String((0xFFFFFFFF & ~(1 << (settingsData.ports.port_status - 1))) >>> 0)); return true; })()`);
  const loraProfile = await card();
  check(`${tag} features: LoRaWAN row comes first and reads region, DR as SF, status and rejoin intervals`, lora[0].name === 'LoRaWAN' && lora[0].enabled
    && lora[0].detail.length === 2 && lora[0].detail[0] === 'EU 868 · DR5 = SF7 / 125 kHz' && lora[0].detail[1] === 'Status every 1 h · rejoin every 2 h', lora[0]);
  check(`${tag} features: LoRaWAN data rate follows the region`, row(loraUs, 'LoRaWAN').detail[0] === 'US 915 · DR0 = SF10 / 125 kHz', row(loraUs, 'LoRaWAN'));
  check(`${tag} features: LoRaWAN names a non-custom ADR profile and says when status is not sent`, /^US 915 · ADR mobile, long range$/.test(row(loraProfile, 'LoRaWAN').detail[0]) && row(loraProfile, 'LoRaWAN').detail[1] === 'Status not sent · rejoin every 2 h', row(loraProfile, 'LoRaWAN'));
}
// Actions card: every button has an icon; Import settings sits next to Export settings; Import opens
// the same file picker as the All settings card (and so the same preview).
async function actionsImport(tag) {
  await evaluate(`(() => { document.body.classList.add('has-status'); displayMainCommands(); window.__importClicks = 0;
    document.getElementById('import-file').click = () => { window.__importClicks += 1; }; return true; })()`);
  const buttons = await evaluate(`Array.from(document.querySelectorAll('#main-commands button')).map(b => ({ text: b.textContent.trim(), icon: (b.querySelector('.icon') || {}).className || '' }))`);
  await focus('#main-commands button[onclick*="import-file"]');
  await sleep(60);
  const clicks = await evaluate(`window.__importClicks`);
  const imp = buttons.find(b => b.text === 'Import settings');
  const exp = buttons.find(b => b.text === 'Export settings');
  check(`${tag} Actions: Import settings sits before Export settings, each with its file icon`, imp && exp && /file-arrow-up/.test(imp.icon) && /file-arrow-down/.test(exp.icon)
    && buttons.indexOf(imp) + 1 === buttons.indexOf(exp), buttons);
  check(`${tag} Actions: Import settings opens the settings file picker`, clicks === 1, { clicks });
  check(`${tag} Actions: every button carries an icon`, buttons.length > 0 && buttons.every(b => /\bicon\b/.test(b.icon)), buttons);
}
// Device card: the collar's Bluetooth address follows the name in small print. The first status
// of a connection asks for it (cmd_get_mac, 20 B7 00), the reply fills the card and "Copy device
// info", a collar without a device_name gets its advertised "SP" + address name even when the
// browser calls it Zephyr, and a disconnect clears it.
async function deviceMac(tag) {
  await evaluate(FAKE_DEVICE);
  const status = `handleNotifications({ target: { value: new DataView(new Uint8Array([4, 0, 0, 0, 0, 100, 0, 128, 3, 128, 128, 128, 0x18, 0x80, 0x55, 0, 0]).buffer) } })`;
  const state = () => evaluate(`(() => { const el = document.getElementById('device-mac'); const name = document.getElementById('sticky-status-name'); const row = name.parentElement.getBoundingClientRect();
    const card = document.getElementById('sticky-status-bar').getBoundingClientRect(); const box = el.getBoundingClientRect();
    return { text: el.textContent, shown: box.width > 0, name: name.textContent, asks: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xB7), copied: window.__copied,
      fontSize: parseFloat(getComputedStyle(el).fontSize), nameSize: parseFloat(getComputedStyle(name).fontSize), inside: box.width === 0 || (box.left >= card.left && box.right <= card.right + 0.5), cardHeight: Math.round(card.height), rowHeight: Math.round(row.height) }; })()`);
  await evaluate(`(() => { window.__savedDevice = device; window.__savedName = currentSettingValues.get(String(settingsData.settings.device_name.id));
    window.__copied = null; navigator.clipboard.writeText = text => { window.__copied = text; return Promise.resolve(); };
    window.scrollTo(0, 0); document.body.classList.add('connected', 'has-status');
    device = { name: 'Zephyr', gatt: { connected: true } }; autoLoaded = true; lrUpdateMode = false; firmwareV5Mode = false; resetCollarMac();
    updateSettingDisplay(settingsData.settings.device_name.id, ''); ${status}; return true; })()`);
  await sleep(150);
  const asked = await state();
  await evaluate(`(() => { handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xFD, 6, 0x39, 0x10, 0x05, 0x2A, 0x3B, 0xE5]).buffer) } }); return true; })()`);
  await sleep(100);
  await evaluate(`(() => { ${status}; copyDeviceInfo(); return true; })()`);
  await sleep(150);
  const known = await state();
  await evaluate(`(() => { updateSettingDisplay(settingsData.settings.device_name.id, 'LION7'); copyDeviceInfo(); return true; })()`);
  await sleep(100);
  const named = await state();
  await evaluate(`(() => { resetCollarMac(); copyDeviceInfo(); return true; })()`);
  await sleep(100);
  const cleared = await state();
  await evaluate(`(() => { device = window.__savedDevice; updateSettingDisplay(settingsData.settings.device_name.id, window.__savedName === undefined ? '' : window.__savedName); return true; })()`);
  check(`${tag} device card: the first status asks for the Bluetooth address (20 B7 00), nothing is shown before the reply`, asked.asks.length === 1 && JSON.stringify(asked.asks[0]) === JSON.stringify([0x20, 0xB7, 0]) && !asked.shown && asked.name === 'Zephyr', asked);
  check(`${tag} device card: the address follows the name in small print, inside the card, and is not asked for again`, known.text === 'E5:3B:2A:05:10:39' && known.shown && known.inside && known.fontSize <= 12 && known.fontSize < known.nameSize && known.asks.length === 1, known);
  check(`${tag} device card: a collar without a device name shows its advertised SP name instead of Zephyr`, known.name === 'SP051039' && named.name === 'LION7' && named.text === 'E5:3B:2A:05:10:39', { known: known.name, named: named.name });
  check(`${tag} Copy device info carries the Bluetooth address right after the name`, /^E5:3B:2A:05:10:39(\t|$)/.test(known.copied || '') && /^LION7\tE5:3B:2A:05:10:39(\t|$)/.test(named.copied || ''), { known: known.copied, named: named.copied });
  check(`${tag} device card: the address is cleared with the connection`, !cleared.shown && cleared.text === '' && !/E5:3B/.test(cleared.copied || ''), cleared);
}
// Actions card: "Reset GPS module" (cmd_reset_gps, 20 A6 00) is offered on firmware 8.0 or newer
// only; older firmware answers "done" while a GPS that stopped after failed fixes stays off.
async function gpsReset(tag) {
  await evaluate(FAKE_DEVICE);
  const saved = await evaluate(`JSON.stringify(lastStatusInfo)`);
  const state = () => evaluate(`(() => { const b = Array.from(document.querySelectorAll('#main-commands button')).find(x => x.textContent.trim() === 'Reset GPS module');
    return { shown: Boolean(b), disabled: b ? b.disabled : null, icon: b ? (b.querySelector('.icon') || {}).className || '' : '',
      sends: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xA6), statusRequests: window.__writes.filter(w => w[0] === 0x20 && w[1] === 0xA4).length,
      toast: document.getElementById('toast').innerText }; })()`);
  const withFw = (major, minor) => evaluate(`(() => { lastStatusInfo = { ...(lastStatusInfo || {}), ver_fw_major: ${major}, ver_fw_minor: ${minor} }; document.body.classList.add('has-status'); displayMainCommands(); return true; })()`);
  const reply = ok => evaluate(`(() => { document.getElementById('toast').innerText = ''; handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xF3, 2, 0xA6, ${ok}]).buffer) } }); return true; })()`);
  await withFw(7, 3);
  const old = await state();
  await withFw(8, 0);
  const shown = await state();
  await evaluate(`(() => { Array.from(document.querySelectorAll('#main-commands button')).find(x => x.textContent.trim() === 'Reset GPS module').click(); return true; })()`);
  await sleep(100);
  const sent = await state();
  await evaluate(`(() => { resetGpsModule(); return true; })()`);
  await sleep(100);
  const again = await state();
  await reply(1);
  await sleep(100);
  const done = await state();
  await evaluate(`(() => { resetGpsModule(); return true; })()`);
  await sleep(100);
  await reply(0);
  await sleep(100);
  const failed = await state();
  await withFw(7, 3);
  await reply(1);
  await sleep(100);
  const oldReply = await state();
  await evaluate(`(() => { lastStatusInfo = ${saved}; displayMainCommands(); return true; })()`);
  check(`${tag} actions: Reset GPS module is hidden on firmware 7.3 and shown with an icon on 8.0`, !old.shown && shown.shown && !shown.disabled && /\bicon\b/.test(shown.icon), { old, shown });
  check(`${tag} actions: Reset GPS module sends 20 A6 00 once and stays disabled until the reply`, sent.sends.length === 1 && JSON.stringify(sent.sends[0]) === JSON.stringify([0x20, 0xA6, 0]) && sent.disabled && again.sends.length === 1, { sent, again });
  check(`${tag} actions: the confirmed GPS reset says the next fix is cold, re-enables the button and refreshes the status`, /GPS module reset/.test(done.toast) && !done.disabled && done.statusRequests === sent.statusRequests + 1, { done });
  check(`${tag} actions: a failed GPS reset names the receiver, and a reply on older firmware names the reboot`, failed.sends.length === 2 && /did not answer after the reset/.test(failed.toast) && !failed.disabled && /before 8\.0/.test(oldReply.toast), { failed, oldReply });
}
// Post-DFU reconnect (Chrome on macOS can wait on gatt.connect() forever): an attempt is cut off
// and cancelled, the overlay offers "Scan for device" after a minute of trying, and a device picked
// there replaces the hanging attempt instead of being ignored.
async function dfuReconnect(tag) {
  await evaluate(`loadDfuScriptsIfNeeded().then(() => { DfuApp.init(); return true; })`);
  const unit = await evaluate(`(async () => { const t = DfuApp._reconnectTest; let cancelled = 0;
    const dev = { id: 'old', gatt: { connected: false, disconnect: () => { cancelled += 1; } } };
    const saved = t.state.mcumgr; t.state.mcumgr = { attachDevice: () => new Promise(() => {}) };
    const start = Date.now(); let message = '';
    try { await t.attachWithTimeout(dev, 300); } catch (error) { message = error.message; }
    t.state.mcumgr = saved; return { message, cancelled, ms: Date.now() - start }; })()`);
  check(`${tag} DFU reconnect: a hanging connect is cut off and cancelled`, /no answer/.test(unit.message) && unit.cancelled === 1 && unit.ms < 2000, unit);

  await evaluate(`(() => { const t = DfuApp._reconnectTest; window.__attached = []; window.__oldCancelled = 0;
    let rejectOld = null;
    window.__oldDevice = { id: 'old', name: 'Zephyr', gatt: { connected: false, disconnect: () => { window.__oldCancelled += 1; if (rejectOld) rejectOld(new Error('aborted')); } } };
    window.__newDevice = { id: 'new', name: 'SP051307', gatt: { connected: false, disconnect: () => {} } };
    t.state.mcumgr = { attachDevice: device => { window.__attached.push(device.id);
      return device.id === 'old' ? new Promise((_, reject) => { rejectOld = reject; }) : Promise.resolve(true); } };
    t.state.awaitingReboot = true; t.state.reconnectStart = Date.now() - 61000; t.state.reconnectAttempts = 0;
    window.__pickers = [];
    navigator.bluetooth = { requestDevice: async options => { window.__pickers.push(JSON.parse(JSON.stringify(options))); return window.__newDevice; } };
    t.startAutoReconnect({ device: window.__oldDevice, immediate: true }); return true; })()`);
  await sleep(150);
  const offered = await evaluate(`(() => { const b = document.getElementById('dfu-waiting-scan'); return { visible: !b.classList.contains('hidden'), disabled: b.disabled,
    text: document.getElementById('dfu-waiting-text').textContent, attached: window.__attached.slice() }; })()`);
  check(`${tag} DFU reconnect: after a minute the overlay offers Scan for device while attempts go on`, offered.visible && !offered.disabled && /Scan for device/.test(offered.text) && offered.attached.join() === 'old', offered);
  await evaluate(`(() => { document.getElementById('dfu-waiting-scan').click(); return true; })()`);
  await sleep(300);
  const picked = await evaluate(`({ attached: window.__attached.slice(), oldCancelled: window.__oldCancelled, active: DfuApp._reconnectTest.state.autoReconnectActive,
    existing: DfuApp._reconnectTest.state.existingDevice && DfuApp._reconnectTest.state.existingDevice.id, pickers: window.__pickers })`);
  const filters = picked.pickers[0] && picked.pickers[0].filters;
  check(`${tag} DFU reconnect: a device picked in the chooser replaces the hanging attempt`, picked.attached.join() === 'old,new' && picked.oldCancelled >= 1 && !picked.active && picked.existing === 'new', picked);
  check(`${tag} DFU reconnect: the chooser lists collars by manufacturer, not by an exact name a Mac may not know`,
    ios ? picked.pickers[0].acceptAllDevices === true : (Array.isArray(filters) && filters.length === 1 && filters[0].manufacturerData && !filters[0].name), picked.pickers);
}
// The built-in DFU list: newest first, the latest standard release in a "Recommended" group at
// the top, AirQ builds in their own group at the bottom, and a hint when both are present.
async function dfuList(tag) {
  const read = () => evaluate(`(() => { const sel = document.getElementById('dfu-bundled-select');
    return { placeholder: sel.options[0].textContent, groups: Array.from(sel.querySelectorAll('optgroup')).map(g => ({ label: g.label, options: Array.from(g.querySelectorAll('option')).map(o => o.textContent) })),
      hint: document.getElementById('dfu-bundled-hint').textContent, hintHidden: document.getElementById('dfu-bundled-hint').classList.contains('hidden') }; })()`);
  const initWith = async info => {
    await evaluate(`(() => { ${info ? `sessionStorage.setItem('dfuDeviceInfo', JSON.stringify(${J(info)}))` : `sessionStorage.removeItem('dfuDeviceInfo')`}; return true; })()`);
    await evaluate(`loadDfuScriptsIfNeeded().then(() => { DfuApp.init(); return true; })`);
    await waitFor(`document.querySelector('#dfu-bundled-select optgroup')`);
    await sleep(100);
    return read();
  };
  const versionOf = label => label.match(/v(\d+\.\d+\.\d+)/)[1];
  const descending = labels => labels.every((l, i) => i === 0 || versionOf(labels[i - 1]).localeCompare(versionOf(l), undefined, { numeric: true }) >= 0);

  const all = await initWith(null);
  const first = all.groups[0], last = all.groups[all.groups.length - 1];
  check(`${tag} DFU list without a device: Recommended group first, with the latest standard release tagged`, /^Recommended: latest standard firmware v8\.0\.4/.test(first.label) && first.options.length === 15 && first.options.every(o => /^v8\.0\.4 \(latest\) •/.test(o)) && /most collars need v8\.0\.4/.test(all.placeholder), { first, placeholder: all.placeholder });
  check(`${tag} DFU list without a device: older standard releases follow, newest first, migration tagged`, all.groups[1].label === 'Older standard firmware' && descending(all.groups[1].options) && all.groups[1].options.some(o => /^v5\.0\.1 \(migration\) •/.test(o)) && !all.groups[1].options.some(o => /latest/.test(o)), all.groups[1]);
  check(`${tag} DFU list without a device: AirQ builds in their own last group, newest first, with a hint`, /^Air quality \(AirQ\) builds/.test(last.label) && descending(last.options) && last.options.every(o => /AirQ/.test(o)) && last.options.filter(o => /\(latest AirQ\)/.test(o)).length === 4 && !all.hintHidden && /AirQ builds only run on rangeredge collars/.test(all.hint), { last, hint: all.hint });

  const ranger = await initWith({ deviceName: 'SP051307', fwVersion: '8.0', hwVersion: '1.8', fwType: 0, hwType: 5, updatedAt: Date.now() });
  check(`${tag} DFU list for a rangeredge 1.8 on 8.0: one recommended v8.0.4, older 8.0.1/7.x/6.x, one AirQ per release`, ranger.groups[0].options.length === 1 && /^v8\.0\.4 \(latest\) • rangeredge_nrf52840@1\.8\.0$/.test(ranger.groups[0].options[0]) && ranger.groups[1].options.every(o => /rangeredge_nrf52840@1\.8\.0$/.test(o)) && ranger.groups[2].options.every(o => /\(AirQ\)@1\.8\.0$/.test(o)) && /AirQ/.test(ranger.hint), ranger);

  const collar = await initWith({ deviceName: 'CE0001', fwVersion: '8.0', hwVersion: '1.5', fwType: 0, hwType: 8, updatedAt: Date.now() });
  // Firmware before 7.2 reboots on a supervision timeout, so it uploads one packet at a time.
  const windowValue = `document.getElementById('dfu-upload-window').value`;
  const onEight = await evaluate(windowValue);
  await initWith({ deviceName: 'SP000614', fwVersion: '6.14', hwVersion: '1.8', fwType: 5, hwType: 5, updatedAt: Date.now() });
  const onSix = await evaluate(`({ value: ${windowValue}, logged: Array.from(document.querySelectorAll('#log .log-entry, .log-entry')).some(l => /Firmware v6\\.14 is older than 7\\.2: uploading one packet at a time\\./.test(l.textContent)) })`);
  await initWith({ deviceName: 'SP051307', fwVersion: '8.0', hwVersion: '1.8', fwType: 0, hwType: 5, updatedAt: Date.now() });
  const backOnEight = await evaluate(windowValue);
  await evaluate(`(() => { const i = document.getElementById('dfu-upload-window'); i.value = '2'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await initWith({ deviceName: 'SP000614', fwVersion: '6.14', hwVersion: '1.8', fwType: 5, hwType: 5, updatedAt: Date.now() });
  const typed = await evaluate(windowValue);
  await evaluate(`(() => { const i = document.getElementById('dfu-upload-window'); delete i.dataset.userSet; i.value = '3'; return true; })()`);
  // A link lost mid-upload says when, and whether the device had answered at all.
  const lost = await evaluate(`(() => {
    const s = DfuApp._reconnectTest.state; const cb = s.mcumgr._disconnectCallback; const lines = () => Array.from(document.querySelectorAll('#log .log-entry')).map(l => l.textContent);
    Object.assign(s, { uploadInProgress: true, uploadStartedAt: Date.now() - 2300, uploadFirstAckAt: null, uploadAckedBytes: 0, uploadTotalBytes: 365734, awaitingReboot: false });
    cb(); const early = lines().pop();
    Object.assign(s, { uploadInProgress: true, uploadStartedAt: Date.now() - 9000, uploadFirstAckAt: Date.now() - 1000, uploadAckedBytes: 4096 });
    cb(); const later = lines().filter(l => /Connection lost/.test(l)).pop();
    return { early, later, inProgress: s.uploadInProgress };
  })()`);
  check(`${tag} DFU connection lost mid-upload: the log names the time since the start and the acknowledged bytes, with a timestamp`,
    /^\[\d\d:\d\d:\d\d\.\d{3}\] DFU: Connection lost during the upload, 2\.3 s after it started, before the device acknowledged the first packet\.$/.test(lost.early)
      && /9\.0 s after it started; the device had acknowledged 4096 of 365734 bytes\.$/.test(lost.later) && lost.inProgress === false, lost);
  check(`${tag} DFU packets in flight: 3 on 8.0, 1 on 6.14 with a log line, 3 again on 8.0, a typed value is kept`,
    onEight === '3' && onSix.value === '1' && onSix.logged && backOnEight === '3' && typed === '2', { onEight, onSix, backOnEight, typed });

  check(`${tag} DFU list for a collaredge: no AirQ group, hint says most collars need the latest`, collar.groups.length === 2 && !collar.groups.some(g => /AirQ/.test(g.label)) && collar.groups[0].options.length === 1 && /^v8\.0\.4 \(latest\) • collaredge_nrf52840@1\.5\.0$/.test(collar.groups[0].options[0]) && /Most collars need the latest firmware \(v8\.0\.4\)/.test(collar.hint) && !/AirQ/.test(collar.hint), collar);
}
// The MCUboot header of OpenCollar builds says 0.0.0, so the version people see after a DFU
// must come from the file name; a zero header version must never be shown.
async function dfuVersion(tag) {
  await evaluate(`loadDfuScriptsIfNeeded().then(() => true)`);
  const got = await evaluate(`({
    standard: DfuApp.firmwareVersionFromFileName('open-collar-rangeredge_nrf52840-hv1.8.0-v8.0.3.bin'),
    airq: DfuApp.firmwareVersionFromFileName('open-collar-rangeredge_airq_nrf52840-hv1.4.0-v8.0.1.bin'),
    migration: DfuApp.firmwareVersionFromFileName('open-collar-rangeredge_nrf52840-hv1.4.0-v5.0.1.bin'),
    upper: DfuApp.firmwareVersionFromFileName('OPEN-COLLAR-COLLAREDGE_NRF52840-HV1.5.0-V8.0.3.BIN'),
    suffixed: DfuApp.firmwareVersionFromFileName('open-collar-rangeredge_nrf52840-hv1.8.0-v8.0.1-debug.bin'),
    plain: DfuApp.firmwareVersionFromFileName('firmware.bin'),
    empty: DfuApp.firmwareVersionFromFileName(''),
    zero: DfuApp.meaningfulVersion('0.0.0'),
    zeroShort: DfuApp.meaningfulVersion('0.0'),
    real: DfuApp.meaningfulVersion('8.0.3'),
    missing: DfuApp.meaningfulVersion(null),
    pipeline: ['5.0.1', '6.14', '7.1.0', '7.2', '7.2.0', '8.0', '', null].map(v => DfuApp.defaultPipelineDepthFor(v)),
    logTime: DfuApp.formatDfuLogTime(new Date(2026, 10, 30, 9, 5, 7, 42)),
  })`);
  check(`${tag} DFU pipeline default: one packet below firmware 7.2, three from 7.2 on and when unknown`,
    JSON.stringify(got.pipeline) === JSON.stringify([1, 1, 1, 3, 3, 3, 3, 3]), got.pipeline);
  check(`${tag} DFU log time carries milliseconds`, got.logTime === '09:05:07.042', got.logTime);
  check(`${tag} DFU version: the file name yields the release version for every bundled naming shape`,
    got.standard === '8.0.3' && got.airq === '8.0.1' && got.migration === '5.0.1' && got.upper === '8.0.3' && got.suffixed === '8.0.1' && got.plain === null && got.empty === null, got);
  check(`${tag} DFU version: a 0.0.0 header version counts as unknown, a real one is kept`,
    got.zero === null && got.zeroShort === null && got.real === '8.0.3' && got.missing === null, got);
}
// LP0 offload (beta): only on 8.1+ firmware (8.2.0 beta schema). The panel edits single bytes of the
// node parameters through the shared hidden input, Generate fills a random master key, the
// card sends the start command and renders the device's job reply, and nothing of this is
// shown with the 8.0.1 schema or an 8.0 status.
async function lp0Offload(tag) {
  const before = await evaluate(`({ panel: Boolean(document.getElementById('panel-lp0')), card: !document.getElementById('lp0-area').classList.contains('hidden'),
    feature: Array.from(document.querySelectorAll('#features-list .feature-name')).map(n => n.textContent).includes('LP0 offload') })`);
  check(`${tag} LP0: nothing offered on the 8.0.1 schema`, !before.panel && !before.card && !before.feature, before);
  // Reload with the 8.2.0 schema and an 8.1 status, as a connected pre-release collar would give.
  const seeded = await evaluate(`loadSettings('settings/settings-v8.2.0.json').then(() => { lastStatusInfo = { ver_fw_major: 8, ver_fw_minor: 1, fwVersion: '8.1', hwVersion: '1.8', fwType: 0, hwType: 5 };
    displaySettings(); const errors = [];
    Object.entries(settingsData.settings).forEach(([k, s]) => { try { const v = s.conversion === 'byte_array' ? stripBytes(normalizeRenderableValue(s.default)) : normalizeRenderableValue(s.default); currentSettingValues.set(String(s.id), v); setInputValue(s.id, v); } catch (e) { errors.push(k + ': ' + e.message); } });
    document.querySelectorAll('.setting.disabled').forEach(row => row.classList.remove('disabled'));
    settingsDraft.reset(); mountSettingsPanels(); renderLp0Section(); renderFeatures(); return errors; })`);
  if (seeded.length) console.log('seeding 8.2.0 values raised errors:', seeded);
  const shown = await evaluate(`({ panel: Boolean(document.getElementById('panel-lp0')), beta: Boolean(document.querySelector('#panel-lp0 .panel-beta-tag')), card: !document.getElementById('lp0-area').classList.contains('hidden'),
    summary: document.querySelector('#panel-lp0 .panel-summary').textContent, feature: Array.from(document.querySelectorAll('#features-list .feature-item')).map(n => n.querySelector('.feature-name').textContent + ':' + n.querySelector('.feature-status').textContent).find(t => /LP0/.test(t)),
    ports: Array.from(document.getElementById('lp0-offload-port').options).map(o => o.textContent) })`);
  check(`${tag} LP0: panel with beta tag, card, Features row and port list appear on 8.1`, shown.panel && shown.beta && shown.card && /^Offloading off\. Cluster master key is the all-zero default\.$/.test(shown.summary) && shown.feature === 'LP0 offload:Disabled' && shown.ports[0] === 'all message types' && shown.ports.some(p => /LP0 station statistics \(port 23\)/.test(p)), shown);

  const role = '#panel-lp0 .panel-field[data-keys~="lp0_node_params"][data-byte="0"] select';
  const stationId = '#panel-lp0 .panel-field[data-keys~="lp0_node_params"][data-byte="1"] input';
  const hidden = `document.getElementById('new-value-' + settingsData.settings.lp0_node_params.id).value`;
  const start = await evaluate(`({ role: ${q(role)}.value, hidden: ${hidden}, idDisabled: ${q(stationId)}.disabled, reason: ${q(stationId)}.closest('.panel-field').querySelector('.panel-field-reason').textContent })`);
  check(`${tag} LP0: role reads byte 0, station ID stays editable while the role is off (set up first, choose the role last)`, start.role === '0' && start.hidden === '00000A013C' && !start.idDisabled && start.reason === '', start);
  await evaluate(`(() => { const s = ${q(role)}; s.value = '1'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(60);
  const tracker = await evaluate(`({ idDisabled: ${q(stationId)}.disabled, reason: ${q(stationId)}.closest('.panel-field').querySelector('.panel-field-reason').textContent })`);
  check(`${tag} LP0: the tracker role greys out the station ID with a reason`, tracker.idDisabled && /offload station/.test(tracker.reason), tracker);
  await evaluate(`(() => { const s = ${q(role)}; s.value = '2'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(60);
  const station = await evaluate(`({ hidden: ${hidden}, idDisabled: ${q(stationId)}.disabled, draft: settingsDraft.size, summary: document.querySelector('#panel-lp0 .panel-summary').textContent,
    feature: Array.from(document.querySelectorAll('#features-list .feature-item')).map(n => n.querySelector('.feature-name').textContent + ':' + n.querySelector('.feature-status').textContent + ':' + (n.querySelector('.feature-detail') || {}).textContent).find(t => /LP0/.test(t)) })`);
  check(`${tag} LP0: choosing the station role writes byte 0 only, enables the station ID, updates summary and Features`, station.hidden === '02000A013C' && !station.idDisabled && station.draft === 1 && /^Offload station, ID 0 of 10 slots/.test(station.summary) && station.feature === 'LP0 offload:Enabled:Station, ID 0', station);
  const focused = await focus(stationId);
  await keys.backspace();
  await keys.type('3');
  await sleep(60);
  const typed = await evaluate(`({ hidden: ${hidden}, value: ${q(stationId)}.value })`);
  check(`${tag} LP0: typing a station ID writes byte 1 and keeps the other bytes`, focused && typed.hidden === '02030A013C' && typed.value === '3', typed);
  await blur(stationId);

  const keyInput = '#panel-lp0 .panel-field[data-keys~="lp0_master_key"] input';
  const warned = await evaluate(`${q(keyInput)}.closest('.panel-field').querySelector('.panel-field-warning').textContent`);
  await evaluate(`${q('#panel-lp0 .panel-field[data-keys~="lp0_master_key"] .panel-generate')}.click()`);
  await sleep(60);
  const generated = await evaluate(`({ value: ${q(keyInput)}.value, type: ${q(keyInput)}.type, hidden: document.getElementById('new-value-' + settingsData.settings.lp0_master_key.id).value,
    warning: ${q(keyInput)}.closest('.panel-field').querySelector('.panel-field-warning').textContent, summary: document.querySelector('#panel-lp0 .panel-summary').textContent })`);
  check(`${tag} LP0: Generate fills a random 16-byte master key, shows it and clears the all-zero warning`, /all-zero|All zeros/.test(warned) && /^[0-9A-F]{32}$/.test(generated.value) && generated.type === 'text' && generated.hidden === generated.value && generated.warning === '' && /Cluster master key set/.test(generated.summary), { warned, generated });
  await evaluate(`(() => { window.__copied = null; navigator.clipboard.writeText = text => { window.__copied = text; return Promise.resolve(); }; return true; })()`);
  await evaluate(`${q('#panel-lp0 .panel-field[data-keys~="lp0_master_key"] .panel-copy')}.click()`);
  await sleep(80);
  const copied = await evaluate(`({ copied: window.__copied, toast: document.getElementById('toast').innerText, icon: Boolean(${q('#panel-lp0 .panel-field[data-keys~="lp0_master_key"] .panel-copy .icon.copy')}) })`);
  check(`${tag} LP0: the copy button puts the generated key on the clipboard`, copied.icon && copied.copied === generated.value && /copied/i.test(copied.toast), copied);
  const credentialCopies = [];
  for (const key of ['lp0_dev_addr', 'lp0_app_key', 'lp0_network_key']) {
    const field = `#panel-lp0 .panel-field[data-keys~="${key}"]`;
    await evaluate(`(() => { window.__copied = null; return true; })()`);
    await evaluate(`${q(`${field} .panel-copy`)}.click()`);
    await sleep(80);
    credentialCopies.push(await evaluate(`({ key: '${key}', copied: window.__copied, value: ${q(`${field} input`)}.value, toast: document.getElementById('toast').innerText })`));
  }
  check(`${tag} LP0: the device address, app key and network key each have a copy button`, credentialCopies.every(c => c.copied !== null && c.copied === c.value && /copied/i.test(c.toast)), credentialCopies);

  const checks = '#panel-lp0 .panel-field[data-keys~="lp0_signal_checks"][data-byte="3"] input';
  const master = '#panel-lp0 .panel-field[data-keys~="lp0_signal_checks"][data-byte="0"] select';
  const rssiBefore = await evaluate(`({ value: ${q(checks)}.value, disabled: ${q(checks)}.disabled })`);
  await evaluate(`(() => { const s = ${q(master)}; s.value = '0'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await sleep(60);
  const rssiAfter = await evaluate(`({ disabled: ${q(checks)}.disabled, hidden: document.getElementById('new-value-' + settingsData.settings.lp0_signal_checks.id).value })`);
  check(`${tag} LP0: the RSSI threshold stays editable with the signal-check master switch off (default 100 = -100 dBm, margin check off by default)`, rssiBefore.value === '100' && !rssiBefore.disabled && !rssiAfter.disabled && rssiAfter.hidden === '000101640014', { rssiBefore, rssiAfter });

  // The card: start sends 20 CF 03 <medium> <selection> <port>; the reply renders the job.
  await evaluate(FAKE_DEVICE);
  await evaluate(`(() => { document.getElementById('lp0-offload-medium').value = '0'; document.getElementById('lp0-offload-selection').value = '2'; document.getElementById('lp0-offload-port').value = '4'; startLp0Offload(); return true; })()`);
  await sleep(120);
  const sent = await evaluate(`({ writes: window.__writes, status: document.getElementById('lp0-job-status').textContent })`);
  check(`${tag} LP0: Start offload sends the start command with medium, selection and port`, sent.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xCF, 0x03, 0, 2, 4])) && /Waiting for the device/.test(sent.status), sent);
  const reply = [0x20, 0xCF, 17, 7, 0, 0, 0, 3, 0, 2, 4, 1, 0x89, 0xFF, 0xFF, 0xFF, 42, 0, 0, 0]; // job 7, discovering, LP0, unconfirmed, port 4, 1 attempt, -119 (EINPROGRESS in newlib), 42 confirmed
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(reply)}).buffer) } })`);
  await sleep(80);
  const answered = await evaluate(`({ status: document.getElementById('lp0-job-status').textContent, toast: document.getElementById('toast').innerText, state: document.querySelector('#lp0-job-status .lp0-job-state').textContent })`);
  check(`${tag} LP0: the device's job reply is decoded into the card`, /Start answered: discovering/.test(answered.state) && /in progress/.test(answered.status) && /Job 7/.test(answered.status) && /unconfirmed records over LP0/.test(answered.status) && /port 4/.test(answered.status) && /42 records confirmed saved/.test(answered.status) && /Offload job 7 discovering/.test(answered.toast), answered);
  // 2026-10-27 schema: the GPS-fix-before-offloading toggle in the panel and the Recover SD card button.
  const gpsToggle = '#panel-lp0 .panel-field[data-keys~="lp0_gps_before_start"] input';
  await evaluate(`${q(gpsToggle)}.click()`);
  await sleep(50);
  const gpsBefore = await evaluate(`({ hidden: document.getElementById('new-value-' + settingsData.settings.lp0_gps_before_start.id).value, summary: document.querySelector('#panel-lp0 .panel-summary').textContent,
    stationHidden: document.getElementById('lp0-station-status').classList.contains('hidden'), networkSwitch: Boolean(document.querySelector('#panel-network .panel-field[data-keys~="lr_enabled"] input')), fixTime: Boolean(document.querySelector('#panel-positioning .panel-field[data-keys~="ublox_require_time"] input')),
    retries: Boolean(document.querySelector('#panel-lp0 .panel-field[data-keys~="lp0_discovery_retry_count"] input')) })`);
  check(`${tag} LP0: GPS fix before offloading is a panel toggle with a summary sentence; LoRaWAN, fix-time and discovery-retry fields exist; no station block while the device reports no station role`, gpsBefore.hidden === 'true' && /GPS fix before offloading\./.test(gpsBefore.summary) && gpsBefore.stationHidden && gpsBefore.networkSwitch && gpsBefore.fixTime && gpsBefore.retries, gpsBefore);
  // Station status: shown once the device reports the station role; the newest stored port-23
  // report is read with flash_get_from_head (port 23, start 0, count 1).
  await evaluate(`(() => { currentSettingValues.set(String(settingsData.settings.lp0_node_params.id), '02030A013C'); renderLp0StationBlock(); window.__writes.length = 0; requestLatestStationReport(); return true; })()`);
  await sleep(60);
  const asked = await evaluate(`({ shown: !document.getElementById('lp0-station-status').classList.contains('hidden'), recoverShown: !document.getElementById('lp0-recover-sd').classList.contains('hidden'), writes: window.__writes, text: document.getElementById('lp0-station-report').textContent })`);
  // Flags: detected, writable, enabled, listening, flash available; all 13 flags known; up 3600 s; 5 visits, 12 packets, 1000 bytes, 7580 MB with 93% free.
  const statsBody = new Array(102).fill(0); statsBody[0] = 3; statsBody[1] = 0x63; statsBody[2] = 0x04; statsBody[3] = 0xFF; statsBody[4] = 0x1F; statsBody[5] = 0x10; statsBody[6] = 0x0E; statsBody[13 + 0 * 4] = 5; statsBody[13 + 6 * 4] = 12; statsBody[13 + 9 * 4] = 0xE8; statsBody[13 + 9 * 4 + 1] = 0x03; statsBody[97] = 0x9C; statsBody[98] = 0x1D; statsBody[101] = 93;
  const stamp = Math.floor(Date.now() / 1000) - 120;
  const stampBytes = [stamp & 0xFF, (stamp >>> 8) & 0xFF, (stamp >>> 16) & 0xFF, (stamp >>> 24) & 0xFF];
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J([29, 23, 0x9D, 102, ...statsBody, ...stampBytes])}).buffer) } })`);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xF3, 2, 0xBC, 1]).buffer) } })`);
  await sleep(60);
  const report = await evaluate(`({ text: document.getElementById('lp0-station-report').textContent, rows: document.querySelectorAll('#lp0-station-report .lp0-station-row').length, warn: document.querySelectorAll('#lp0-station-report .lp0-station-row.is-warn').length })`);
  check(`${tag} LP0: the station block appears for the station role and loads the newest stored report with flash_get_from_head on port 23`, asked.shown && asked.recoverShown && asked.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xBC, 12, 23, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0])) && /Loading the latest/.test(asked.text), asked);
  check(`${tag} LP0: the stored report renders as station status rows`, /present and writable/.test(report.text) && /listening for trackers/.test(report.text) && /5 complete/.test(report.text) && /12 packets, 1000 bytes/.test(report.text) && /7580 MB, 93% free/.test(report.text) && /Report v3, stored/.test(report.text) && /minutes ago/.test(report.text) && report.rows >= 9 && report.warn === 0, report);
  // Check SD card: 20 D3 00, no reply on success, then the fresh report is fetched; a refusal is a toast.
  await evaluate(`(() => { window.__writes.length = 0; requestLp0RecoverSd(); return true; })()`);
  await sleep(50);
  const recover = await evaluate(`({ writes: window.__writes, toast: document.getElementById('toast').innerText })`);
  await evaluate(`(() => { handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xF3, 2, 0xD3, 0x00]).buffer) } }); return true; })()`);
  await sleep(50);
  const refused = await evaluate(`document.getElementById('toast').innerText`);
  await sleep(3100);
  const noFetch = await evaluate(`({ writes: window.__writes.filter(w => w[1] === 0xBC).length, active: stationReportState.active })`);
  check(`${tag} LP0: Check SD card sends 20 D3 00, a refusal shows a toast and stops the report fetch`, recover.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xD3, 0x00])) && /SD card check requested/.test(recover.toast) && /refused the SD card check/.test(refused) && noFetch.writes === 0 && !noFetch.active, { recover, refused, noFetch });
  await evaluate(`(() => { window.__writes.length = 0; requestLp0RecoverSd(); return true; })()`);
  await sleep(3200);
  const fetched = await evaluate(`({ writes: window.__writes, text: document.getElementById('lp0-station-report').textContent })`);
  const fresh = statsBody.slice(); fresh[5] = 0x20; fresh[6] = 0x1C; fresh[13 + 0 * 4] = 6; // uptime 7200 s, one more visit
  const stamp2 = stamp + 130; const stamp2Bytes = [stamp2 & 0xFF, (stamp2 >>> 8) & 0xFF, (stamp2 >>> 16) & 0xFF, (stamp2 >>> 24) & 0xFF];
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J([29, 23, 0x9D, 102, ...fresh, ...stamp2Bytes])}).buffer) } })`);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array([31, 0xF3, 2, 0xBC, 1]).buffer) } })`);
  await sleep(60);
  const refreshed = await evaluate(`({ text: document.getElementById('lp0-station-report').textContent, toast: document.getElementById('toast').innerText })`);
  check(`${tag} LP0: after an accepted SD card check the app fetches the fresh report and shows it`, fetched.writes.some(w => w[1] === 0xBC) && /Checking for the fresh report/.test(fetched.text) && /6 complete/.test(refreshed.text) && /Fresh station report received/.test(refreshed.toast), { fetched: fetched.writes, refreshed });
  // Refresh state: a cancel of job 0xFFFFFFFF, answered with the current (automatic) job's state.
  await evaluate(`(() => { window.__writes.length = 0; refreshLp0Status(); return true; })()`);
  await sleep(50);
  const probe = await evaluate(`({ writes: window.__writes, status: document.getElementById('lp0-job-status').textContent })`);
  const stateReply = [0x20, 0xD1, 17, 0, 0, 0, 0, 4, 0, 2, 0, 1, 0x7B, 0xFF, 0xFF, 0xFF, 5, 0, 0, 0]; // automatic job, sending, LP0, unconfirmed, all ports, -133 (ESTALE, stale probe), 5 confirmed
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(stateReply)}).buffer) } })`);
  await sleep(60);
  const stateShown = await evaluate(`({ state: document.querySelector('#lp0-job-status .lp0-job-state').textContent, status: document.getElementById('lp0-job-status').textContent, toast: document.getElementById('toast').innerText })`);
  check(`${tag} LP0: Refresh state probes with cancel 0xFFFFFFFF and renders the current automatic job without a result line`, probe.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xD1, 4, 255, 255, 255, 255])) && /State requested/.test(probe.status) && stateShown.state === 'Current state: sending' && /Job automatic/.test(stateShown.status) && /not reported by a state refresh/.test(stateShown.status) && /5 records confirmed saved/.test(stateShown.status) && /Offload state: sending/.test(stateShown.toast), { probe, stateShown });
  await evaluate(`(() => { document.getElementById('lp0-delete-selector').value = '8'; requestLp0DeleteConfirmed(); return true; })()`);
  const overlay = await evaluate(`({ hidden: document.getElementById('lp0-delete-confirm-overlay').classList.contains('hidden'), text: document.getElementById('lp0-delete-confirm-text').textContent })`);
  await evaluate(`lp0DeleteConfirmed()`);
  await sleep(80);
  const deleted = await evaluate(`({ writes: window.__writes, hidden: document.getElementById('lp0-delete-confirm-overlay').classList.contains('hidden') })`);
  check(`${tag} LP0: deleting confirmed logs asks first, then sends D2 01 08`, !overlay.hidden && /LP0 offload station/.test(overlay.text) && deleted.hidden && deleted.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xD2, 0x01, 8])), { overlay, deleted });

  // Statistics report (port 23, id 0x9D) in the Logs card: a replayed flash record decodes.
  const body = new Array(102).fill(0); body[0] = 3; body[1] = 0x63; body[3] = 0xFF; body[4] = 0x1F; body[5] = 0x10; body[6] = 0x0E; body[13 + 6 * 4] = 12; body[13 + 9 * 4] = 0xE8; body[13 + 9 * 4 + 1] = 0x03; body[97] = 0x9C; body[98] = 0x1D; body[101] = 93;
  const frame = [29, 23, 0x9D, 102, ...body, 0, 0, 0, 0];
  await evaluate(`(() => { recentLogState.active = true; recentLogState.port = 23; recentLogState.label = 'lp0 statistics'; recentLogState.records = []; recentLogState.requestedCount = 10; recentLogState.flashBuffer = null;
    tryHandleRecentLogResponse(new Uint8Array(${J(frame)})); finishRecentLogRequest(); return true; })()`);
  const logRow = await evaluate(`({ details: document.querySelector('#recent-log-results .recent-log-details') ? document.querySelector('#recent-log-results .recent-log-details').textContent : '', items: document.querySelectorAll('#recent-log-results .recent-log-list li').length })`);
  check(`${tag} LP0: a stored station statistics report is summarised and expandable in the Logs card`, /Station statistics v3; up 1 hour/.test(logRow.details) && /sd card detected, sd card writable/.test(logRow.details) && /12 data packets saved \(1000 bytes\)/.test(logRow.details) && /SD 7580 MB, 93% free/.test(logRow.details) && logRow.items === 13 + 1 + 21, logRow);

  // An 8.0 status with the 8.1.0 schema loaded by hand: no panel, no card.
  const older = await evaluate(`(() => { lastStatusInfo = { ver_fw_major: 8, ver_fw_minor: 0 }; mountSettingsPanels(); renderLp0Section(); renderFeatures();
    return { panel: Boolean(document.getElementById('panel-lp0')), card: !document.getElementById('lp0-area').classList.contains('hidden'), feature: Array.from(document.querySelectorAll('#features-list .feature-name')).map(n => n.textContent).includes('LP0 offload') }; })()`);
  check(`${tag} LP0: an 8.0 collar with the 8.1.0 schema picked by hand still gets no LP0 panel or card`, !older.panel && !older.card && !older.feature, older);
}
// Logs card on 8.1+ firmware: "Download new logs" starts a Bluetooth transfer of the records not
// yet confirmed over Bluetooth (20 CF 03 03 02 port). The records arrive on port 29 as before;
// the end is found by probing the job state after a short silence, since the firmware sends no
// closing message for these transfers.
async function newLogsDownload(tag) {
  await evaluate(`loadSettings('settings/settings-v8.2.0.json').then(() => { lastStatusInfo = { ver_fw_major: 8, ver_fw_minor: 1, fwVersion: '8.1', hwVersion: '1.8', fwType: 0, hwType: 5 };
    displaySettings(); settingsDraft.reset(); mountSettingsPanels(); renderLp0Section(); renderFeatures(); return true; })`);
  await evaluate(FAKE_DEVICE);
  await evaluate(SAVE_PROBE);
  await evaluate(`(() => { document.body.classList.add('connected'); return true; })()`);
  const offered = await evaluate(`({ rowShown: !document.getElementById('flash-log-new-only-row').classList.contains('hidden'), checked: document.getElementById('flash-log-new-only').checked,
    all: document.getElementById('flash-log-download-button').textContent, byType: document.getElementById('flash-log-type-download-button').textContent })`);
  check(`${tag} new logs: the toggle is offered and on by default, the buttons say "new"`, offered.rowShown && offered.checked && offered.all === 'Download new logs' && offered.byType === 'Download new messages of this type', offered);
  const overlay = () => evaluate(`({ hidden: document.getElementById('flash-log-overlay').classList.contains('hidden'), title: document.getElementById('flash-log-overlay-title').textContent, detail: document.getElementById('flash-log-overlay-progress-text').textContent, message: document.getElementById('flash-log-overlay-message').textContent, writes: window.__writes.slice(), downloads: window.__downloads.slice() })`);
  await evaluate(`(() => { window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  const started = await overlay();
  const startReply = (job, state, result, confirmed) => [0x20, 0xCF, 17, job, 0, 0, 0, state, 3, 2, 0, 0, result & 0xFF, (result >> 8) & 0xFF, (result >> 16) & 0xFF, (result >> 24) & 0xFF, confirmed, 0, 0, 0];
  const stateReply = (job, state, confirmed) => [0x20, 0xD1, 17, job, 0, 0, 0, state, 3, 2, 0, 0, 0x7B, 0xFF, 0xFF, 0xFF, confirmed, 0, 0, 0]; // -133 ESTALE
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(startReply(9, 4, -119, 0))}).buffer) } })`);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array([29, 4, 0xF4, 14, 0, 0, 0, 0, 100, 0, 128, 3, 128, 128, 128, 0x18, 0x80, 0x55, 1, 0, 0, 0]).buffer) } })`);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array([29, 18, 0x97, 4, 1, 2, 3, 4, 2, 0, 0, 0]).buffer) } })`);
  await sleep(300); // progress is redrawn at most every 200 ms
  const streaming = await overlay();
  check(`${tag} new logs: the download sends 20 CF 03 03 02 00 and shows the records as they arrive`, started.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xCF, 3, 3, 2, 0])) && !started.hidden && /Downloading logs \(new\)/.test(started.title) && /Received 2 messages/.test(streaming.detail), { started, streaming });
  await sleep(3300);
  const probed = await overlay();
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(stateReply(9, 6, 2))}).buffer) } })`);
  await sleep(100);
  const done = await overlay();
  check(`${tag} new logs: after 3 s of silence the app probes the job state (cancel 0xFFFFFFFF) and a "done" state completes the download`, probed.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xD1, 4, 255, 255, 255, 255])) && !probed.hidden && /Downloading/.test(probed.title) && done.title === 'Log download complete' && /raw_logs-new-/.test(done.detail) && /ticked them off as delivered/.test(done.message) && (ios || done.downloads.some(d => /raw_logs-new-/.test(d.name))), { probed: probed.writes, done });
  const doneButtons = await evaluate(`({ erase: document.getElementById('flash-log-erase').classList.contains('hidden'), ok: document.getElementById('flash-log-ok').classList.contains('hidden') })`);
  check(`${tag} new logs: the completion dialog reports what was downloaded and offers no erase`, /2 new messages downloaded in/.test(done.message) && /ticked them off as delivered/.test(done.message) && /34 bytes in 2 Bluetooth packets/.test(done.message) && /Statusreport1/.test(done.message.replace(/\s+/g, '')) && /Timestamp1/.test(done.message.replace(/\s+/g, '')) && doneButtons.erase && !doneButtons.ok, { message: done.message, doneButtons });
  // Nothing new: the probe answers done with no records.
  await evaluate(`(() => { document.getElementById('flash-log-ok').click(); window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(startReply(10, 4, -119, 0))}).buffer) } })`);
  await sleep(3300);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(stateReply(10, 6, 0))}).buffer) } })`);
  await sleep(100);
  const empty = await overlay();
  const emptyErase = await evaluate(`document.getElementById('flash-log-erase').classList.contains('hidden')`);
  check(`${tag} new logs: a transfer with no records ends as "No new logs" without an erase button`, empty.title === 'Nothing new to download' && /already been downloaded over Bluetooth/.test(empty.detail) && emptyErase, { empty, emptyErase });
  // Busy collar: an automatic LP0 discovery attempt owns the job slot; the app waits and asks again.
  await evaluate(`(() => { document.getElementById('flash-log-ok').click(); window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J([0x20, 0xCF, 17, 0, 0, 0, 0, 3, 0, 2, 0, 1, 0xF0, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0])}).buffer) } })`); // EBUSY, automatic job discovering
  await sleep(100);
  const busyWait = await overlay();
  await sleep(4200);
  const retried = await overlay();
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(startReply(12, 4, -119, 0))}).buffer) } })`);
  await sleep(3300);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(stateReply(12, 6, 0))}).buffer) } })`);
  await sleep(100);
  const afterBusy = await overlay();
  check(`${tag} new logs: a busy collar is asked again after a pause, with the reason shown meanwhile`, /Collar busy, trying again \(1 of 4\)/.test(busyWait.title) && /automatic LP0 offload attempt \(discovering\)/.test(busyWait.detail) && retried.writes.filter(w => JSON.stringify(w) === JSON.stringify([0x20, 0xCF, 3, 3, 2, 0])).length === 2 && afterBusy.title === 'Nothing new to download', { busyWait, retried: retried.writes, afterBusy });
  // A start the collar refuses for good (no connection generation): the dialog says why.
  await evaluate(`(() => { document.getElementById('flash-log-ok').click(); window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(startReply(10, 4, -128, 0))}).buffer) } })`);
  await sleep(100);
  const busy = await overlay();
  check(`${tag} new logs: a refused start shows why`, busy.title === 'Log download interrupted' && /did not start the transfer: Bluetooth connection no longer valid/.test(busy.detail), busy);
  // Cancel: the device is asked to cancel the job, the reply stays out of the LP0 card.
  await evaluate(`(() => { document.getElementById('flash-log-cancel').click(); window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J(startReply(11, 4, -119, 0))}).buffer) } })`);
  await sleep(60);
  const lp0Before = await evaluate(`document.getElementById('lp0-job-status').textContent`);
  await evaluate(`(() => { document.getElementById('flash-log-cancel').click(); return true; })()`);
  await sleep(60);
  await evaluate(`handleNotifications({ target: { value: new DataView(new Uint8Array(${J([0x20, 0xD1, 17, 11, 0, 0, 0, 5, 3, 2, 0, 0, 0x74, 0xFF, 0xFF, 0xFF, 0, 0, 0, 0])}).buffer) } })`);
  await sleep(60);
  const cancelled = await evaluate(`({ writes: window.__writes, hidden: document.getElementById('flash-log-overlay').classList.contains('hidden'), active: flashLogState.active, lp0: document.getElementById('lp0-job-status').textContent })`);
  check(`${tag} new logs: Cancel asks the device to cancel the job and its reply does not touch the LP0 card`, cancelled.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xD1, 4, 11, 0, 0, 0])) && cancelled.hidden && !cancelled.active && cancelled.lp0 === lp0Before, cancelled);
  // Toggle off: the legacy flash_get_all download.
  await evaluate(`(() => { document.getElementById('flash-log-new-only').click(); window.__writes.length = 0; requestFlashLogDownloadAll(); return true; })()`);
  await sleep(60);
  const legacy = await evaluate(`({ label: document.getElementById('flash-log-download-button').textContent, byType: document.getElementById('flash-log-type-download-button').textContent, writes: window.__writes, title: document.getElementById('flash-log-overlay-title').textContent })`);
  await evaluate(`(() => { document.getElementById('flash-log-cancel').click(); return true; })()`);
  check(`${tag} new logs: with the toggle off the buttons say "all" and the download uses flash_get_all`, legacy.label === 'Download all logs' && legacy.byType === 'Download all messages of this type' && legacy.writes.some(w => JSON.stringify(w) === JSON.stringify([0x20, 0xBB, 1, 0])) && /Downloading logs \(all\)/.test(legacy.title), legacy);
  // An 8.0 device: no toggle, plain labels.
  const older = await evaluate(`(() => { lastStatusInfo = { ver_fw_major: 8, ver_fw_minor: 0 }; renderLp0Section(); return { rowShown: !document.getElementById('flash-log-new-only-row').classList.contains('hidden'), label: document.getElementById('flash-log-download-button').textContent }; })()`);
  check(`${tag} new logs: an 8.0 device gets no toggle and the plain "Download all logs"`, !older.rowShown && older.label === 'Download all logs', older);
}
// The DFU page shows only the header, the DFU cards and the firmware notes. The cards are hidden
// by structure (every other body-level page section), so a new card can never slip onto the DFU
// page again; the LP0 offload card did once because the old id list did not name it.
// A log download streams thousands of packets. The Debug log gets no line per packet but a first
// packet line, a line per pause of 2 s or more and speed summaries; the overlay shows the speed;
// the IndexedDB mirror is written in chunks that read back as the whole capture, and a record in
// the format of before 2026-12-04 (lines in the record itself) still reads.
async function flashLogStream(tag) {
  await evaluate(FAKE_DEVICE);
  await evaluate(SAVE_PROBE);
  await evaluate(`(() => { document.body.classList.add('connected'); document.getElementById('log').innerHTML = '';
    window.__packet = n => { const b = new Uint8Array(1 + 3 * 27); b[0] = 29; for (let r = 0; r < 3; r += 1) { const o = 1 + r * 27; b[o] = 1; b[o + 1] = 1; b[o + 2] = 20;
      for (let k = 0; k < 20; k += 1) b[o + 3 + k] = (n + k) & 255; const ts = 1700000000 + n * 3 + r; b[o + 23] = ts & 255; b[o + 24] = (ts >> 8) & 255; b[o + 25] = (ts >> 16) & 255; b[o + 26] = (ts >>> 24) & 255; } return b; };
    window.__stream = (from, to, ms) => new Promise(resolve => { let n = from; const id = setInterval(() => {
      handleNotifications({ target: { value: new DataView(window.__packet(n).buffer) } }); n += 1; if (n > to) { clearInterval(id); resolve(true); } }, ms); });
    startFlashLogCapture({ logTypeLabel: 'all', requestMode: 'all', requestedPort: 0 }); return true; })()`);
  await evaluate(`window.__stream(1, 50, 50)`);
  await sleep(300);
  const streaming = await evaluate(`({ detail: document.getElementById('flash-log-overlay-progress-text').textContent, lines: flashLogState.lines.length })`);
  check(`${tag} log stream: the overlay shows the count and the current speed`, /^Received 150 messages · \d+\.\d KB\/s$/.test(streaming.detail) && streaming.lines === 50, streaming);
  await sleep(2200);
  await evaluate(`window.__stream(51, 60, 50)`);
  await evaluate(`flashLogPersistQueue.then(() => true)`);
  const stored = await evaluate(`readPersistedFlashLogCapture().then(s => ({ count: s && s.lines.length, same: Boolean(s) && s.lines.join('|') === flashLogState.lines.slice(0, 50).join('|'), lineCount: s && s.lineCount }))`);
  const keys = await evaluate(`openFlashLogDb().then(db => new Promise(r => { const q = db.transaction('flash-log-capture').objectStore('flash-log-capture').getAllKeys(); q.onsuccess = () => { db.close(); r(q.result); }; }))`);
  check(`${tag} log stream: the IndexedDB mirror is written in chunks of new lines and reads back as the whole capture`, stored.same && stored.count === 50 && keys.filter(k => typeof k === 'number').length === 2 && keys.includes('current'), { stored, keys });
  await evaluate(`(() => { showFlashLogFailure('Test stop.'); return true; })()`);
  await evaluate(`flashLogPersistQueue.then(() => true)`);
  await sleep(300);
  const after = await evaluate(`(() => { const entries = Array.from(document.querySelectorAll('#log .log-entry')).map(e => e.textContent.replace(/^\\[[^\\]]*\\] /, ''));
    return { entries, title: document.getElementById('flash-log-overlay-title').textContent }; })()`);
  const recovered = await evaluate(`readPersistedFlashLogCapture().then(s => s && s.lines.length)`);
  const e = after.entries;
  check(`${tag} log stream: no Debug log line per packet; first packet, the pause, a speed summary and the average are logged`,
    !e.some(t => /^Raw data received: 1D/i.test(t)) && !e.some(t => /^Flash log: [A-Za-z0-9+/=]{20,}$/.test(t))
    && e.some(t => /^Flash log: first packet \d+\.\d s after the request\.$/.test(t))
    && e.some(t => /^Flash log: no data for [2-4]\.\d s before packet 51\.$/.test(t))
    && e.some(t => /^Flash log: 60 packets, [\d.]+ KB so far; last \d+ s: [\d.]+ packets\/s, [\d.]+ KB\/s, longest pause \d+ ms, app [\d.]+ ms per packet\.$/.test(t))
    && e.some(t => /^Flash log download interrupted: Test stop\. \(180 messages received, [\d.]+ KB in \d+ s from the first packet to the last, [\d.]+ KB\/s on average\)$/.test(t))
    && after.title === 'Log download interrupted' && recovered === 60, { entries: e, title: after.title, recovered });
  // A capture stored by an older version of the app keeps its lines in the record itself.
  await evaluate(`(() => { document.getElementById('flash-log-cancel').click(); return true; })()`);
  await evaluate(`flashLogPersistQueue.then(() => flashLogDbRequest('readwrite', store => store.put({ deviceName: 'SP05OLD', logTypeLabel: 'all', decodedMessages: 2, lines: ['AQID', 'BAUG'], complete: false }, 'current'))).then(() => true)`);
  const old = await evaluate(`readPersistedFlashLogCapture().then(s => s && s.lines)`);
  await evaluate(`clearPersistedFlashLogCapture().then(() => true)`);
  check(`${tag} log stream: a stored capture from before the chunked format still reads`, JSON.stringify(old) === JSON.stringify(['AQID', 'BAUG']), old);
}

async function dfuPage(tag) {
  await evaluate(`loadSettings('settings/settings-v8.2.0.json').then(() => { lastStatusInfo = { ver_fw_major: 8, ver_fw_minor: 1, fwVersion: '8.1', hwVersion: '1.8', fwType: 0, hwType: 5 };
    displaySettings(); settingsDraft.reset(); mountSettingsPanels(); renderLp0Section(); renderFeatures(); return true; })`);
  const visible = `(() => Array.from(document.querySelectorAll('body > .page-section')).filter(s => getComputedStyle(s).display !== 'none').map(s => s.id))()`;
  const before = await evaluate(visible);
  await evaluate(`(() => { toggleDfuView(true); return true; })()`);
  const during = await evaluate(`({ visible: ${visible}, dfuActive: document.body.classList.contains('dfu-active'), lp0: getComputedStyle(document.getElementById('lp0-area')).display,
    notesInDfu: Boolean(document.querySelector('#dfu-section #firmware-notes-area')), hiddenClasses: Array.from(document.querySelectorAll('body > .page-section')).filter(s => s.classList.contains('hidden')).map(s => s.id) })`);
  await evaluate(`(() => { toggleDfuView(false); return true; })()`);
  const after = await evaluate(visible);
  check(`${tag} DFU page: the LP0 card is on the device page before DFU`, before.includes('lp0-area') && before.includes('status-area'), before);
  check(`${tag} DFU page: only the header and the DFU section stay visible, the LP0 card included in what is hidden`, during.dfuActive && during.visible.join() === 'header-section,dfu-section' && during.lp0 === 'none' && during.notesInDfu, during);
  check(`${tag} DFU page: leaving DFU brings every card back as it was`, after.join() === before.join(), { before, after });
}
async function noBluetoothNote(tag) {
  await evaluate(`(() => { delete navigator.bluetooth; Object.defineProperty(navigator, 'bluetooth', { value: undefined, configurable: true }); initBrowserSupportNote(); return true; })()`);
  const note = await evaluate(`(() => { const n = document.getElementById('browser-support-note'); return { hidden: n.classList.contains('hidden'), text: n.textContent, link: n.querySelector('a') ? n.querySelector('a').href : null }; })()`);
  const toastBefore = await evaluate(`document.getElementById('toast').innerText`);
  await evaluate(`(() => { document.body.classList.remove('connected'); return true; })()`);
  await focus('#connect-button');
  await sleep(100);
  const toast = await evaluate(`document.getElementById('toast').innerText`);
  if (ios) check(`${tag} without Web Bluetooth on iOS the note links to Bluefy`, !note.hidden && /Bluefy/.test(note.text) && /apps\.apple\.com/.test(note.link || ''), note);
  else check(`${tag} without Web Bluetooth the note names Chrome, Edge and Bluefy`, !note.hidden && /Chrome or Edge/.test(note.text) && /Bluefy/.test(note.text), note);
  check(`${tag} Scan without Web Bluetooth shows a toast instead of throwing`, /not available/.test(toast) && toast !== toastBefore, { toast });
}

// A static server for the repository that the test can make stop answering or close.
function staticServer() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon', '.bin': 'application/octet-stream' };
  const state = { mode: 'online', requests: [], overrides: {}, held: new Set(), sockets: new Set() };
  const server = createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    state.requests.push(pathname);
    if (state.mode === 'hold') { state.held.add(res); return; } // never answers: a link that is up but dead slow
    const file = normalize(join(root, pathname === '/' ? 'index.html' : pathname));
    if (state.overrides[pathname] !== undefined) { res.writeHead(200, { 'content-type': types[extname(pathname)] || 'text/plain', 'cache-control': 'no-store' }); res.end(state.overrides[pathname]); return; }
    if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': types[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
  });
  server.on('connection', socket => { state.sockets.add(socket); socket.on('close', () => state.sockets.delete(socket)); });
  const listen = (port = 0) => new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
  const close = () => new Promise(resolve => { state.held.forEach(r => r.destroy()); state.held.clear(); state.sockets.forEach(s => s.destroy()); server.close(() => resolve()); });
  return { state, listen, close };
}
// Evaluates until the expression is true, tolerating the reloads the app triggers itself.
async function waitForQuiet(expression, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await evaluate(`Boolean(${expression})`)) return true; } catch {} await sleep(100); }
  return false;
}
const appOpen = `typeof initSwCacheIndicator === 'function' && document.getElementById('panels-list') && /^Version: (?!unavailable)/.test(document.getElementById('app-version').textContent)`;
async function offlineCache(tag) {
  const srv = staticServer();
  const port = await srv.listen();
  const origin = `http://127.0.0.1:${port}`;
  try {
    // First visit online: the worker installs, claims the page (which reloads once), fills the
    // settings files and then the DFU binaries in the background.
    await navigate(`${origin}/index.html`);
    const ready = await waitForQuiet(`navigator.serviceWorker.controller && ${appOpen}`);
    const cached = await waitForQuiet(`getMissingCacheUrls(getRequiredCacheUrls()).then(m => m.length === 0)`);
    const dfu = await waitForQuiet(`window.dfuCacheStatus && window.dfuCacheStatus.complete`, 90000);
    const dfuStatus = await evaluate(`window.dfuCacheStatus`);
    const binaries = await evaluate(`caches.keys().then(async names => { let n = 0; for (const name of names) n += (await (await caches.open(name)).keys()).filter(r => r.url.includes('/assets/dfu/releases/')).length; return n; })`);
    const manifestFiles = await evaluate(`fetch('assets/dfu/manifest.json').then(r => r.json()).then(m => m.releases.flatMap(r => r.files).length)`);
    const spinnerHidden = await evaluate(`document.getElementById('sw-cache-indicator').classList.contains('hidden')`);
    check(`${tag} offline: the first online visit installs the worker and caches the settings files and every built-in DFU file`, ready && cached && dfu && binaries === manifestFiles && dfuStatus.cached === manifestFiles && spinnerHidden, { ready, cached, dfu, dfuStatus, binaries, manifestFiles, spinnerHidden });
    await waitForQuiet(`/Update check: up to date/.test(document.getElementById('log').textContent)`, 15000); // the silent check ends after the register and script fetch
    const debugLog = await evaluate(`document.getElementById('log').textContent`);
    await evaluate(`(() => { document.getElementById('toast').innerText = ''; document.getElementById('app-version').click(); return true; })()`);
    const upToDate = await waitForQuiet(`/Up to date/.test(document.getElementById('toast').innerText)`, 5000);
    check(`${tag} offline: the Debug log records the silent update check and the DFU cache count; a tap on the version line answers "Up to date"`, /Update check: up to date/.test(debugLog) && debugLog.includes(`Built-in DFU files available offline: ${manifestFiles} of ${manifestFiles}`) && upToDate, { debugLog: debugLog.slice(-300), upToDate });
    // A link that is up but never answers: the app must open from the cache at once.
    srv.state.mode = 'hold';
    srv.state.requests.length = 0;
    let started = Date.now();
    await navigate(`${origin}/index.html`);
    const slowOpen = await waitForQuiet(appOpen, 10000);
    const slowMs = Date.now() - started;
    const slowSchema = await waitForQuiet(`loadSettings('settings/settings-v8.0.1.json').then(() => Boolean(settingsData))`, 5000);
    const slowDfu = await evaluate(`Promise.race([loadDfuManifest().then(m => fetch(m.releases[0].files[0].path)).then(r => r.ok), new Promise(r => setTimeout(() => r('timeout'), 5000))])`);
    const slowVersionShown = await waitForQuiet(`/^Version: (?!unavailable)/.test(document.getElementById('app-version').textContent)`, 2000);
    check(`${tag} offline: with a link that never answers, the cached app opens within 3 seconds`, slowOpen && slowMs < 3000 && slowVersionShown, { slowOpen, slowMs, slowVersionShown, requests: srv.state.requests.slice(0, 5) });
    check(`${tag} offline: a settings schema and a built-in DFU file load from the cache while the link hangs`, slowSchema && slowDfu === true, { slowSchema, slowDfu });
    // No internet at all.
    await srv.close();
    started = Date.now();
    await navigate(`${origin}/index.html`);
    const offlineOpen = await waitForQuiet(appOpen, 10000);
    const offlineMs = Date.now() - started;
    const offlineSchema = await waitForQuiet(`loadSettings('settings/settings-v8.2.0.json').then(() => Boolean(settingsData))`, 5000);
    const offlineNotes = await evaluate(`loadDeviceVersionNotes().then(d => d.notes.length > 0)`);
    check(`${tag} offline: without any connection the cached app opens within 3 seconds with its schemas and firmware notes`, offlineOpen && offlineMs < 3000 && offlineSchema && offlineNotes, { offlineOpen, offlineMs, offlineSchema, offlineNotes });
    await evaluate(`(() => { document.getElementById('toast').innerText = ''; document.getElementById('app-version').click(); return true; })()`);
    const failedCheck = await waitForQuiet(`/Update check failed/.test(document.getElementById('toast').innerText)`, 10000);
    const failedLogged = await evaluate(`/Update check failed/.test(document.getElementById('log').textContent)`);
    check(`${tag} offline: a tap on the version line while offline says the update check failed and why`, failedCheck && failedLogged, { failedCheck, failedLogged, toast: await evaluate(`document.getElementById('toast').innerText`) });
    // A deploy: a worker with a new cache name and a new version.json. The new worker installs
    // the app files fresh, carries the DFU binaries over without downloading them, and the page
    // reloads into the new version by itself.
    const port2 = await srv.listen(port);
    if (port2 !== port) throw new Error(`server came back on port ${port2}, expected ${port}`);
    const workerSource = await (await import('node:fs/promises')).readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'service-worker.js'), 'utf8');
    srv.state.overrides['/service-worker.js'] = workerSource.replace(/^const CACHE_NAME = '[^']*';/m, "const CACHE_NAME = 'app-cache-deploy2';");
    srv.state.overrides['/version.json'] = JSON.stringify({ version: 'deploy-2', commit: 'deadbeef', built_at: '2026-10-28T00:00:00Z' });
    srv.state.mode = 'online';
    srv.state.requests.length = 0;
    // The check is started from the version line while a collar is "connected": the new worker
    // installs, the reload is announced and waits, and runs once the collar is disconnected.
    await evaluate(`(() => { document.body.classList.add('connected'); document.getElementById('toast').innerText = ''; document.getElementById('app-version').click(); return true; })()`);
    const found = await waitForQuiet(`/Update found, installing/.test(document.getElementById('toast').innerText)`, 10000);
    const deferred = await waitForQuiet(`/reloads after you disconnect/.test(document.getElementById('toast').innerText)`, 30000);
    const stillOld = await evaluate(`!/deploy-2/.test(document.getElementById('app-version').textContent)`);
    check(`${tag} offline: a deploy found from the version line installs while connected and announces the deferred reload`, found && deferred && stillOld, { found, deferred, stillOld });
    await evaluate(`(() => { document.body.classList.remove('connected'); return true; })()`);
    const updated = await waitForQuiet(`/deploy-2/.test(document.getElementById('app-version').textContent) && navigator.serviceWorker.controller`, 30000);
    const afterDeploy = await evaluate(`caches.keys().then(async names => ({ names, binaries: names.length ? (await (await caches.open(names[0])).keys()).filter(r => r.url.includes('/assets/dfu/releases/')).length : 0 }))`);
    const downloaded = srv.state.requests.filter(p => p.includes('/assets/dfu/releases/')).length;
    const appFilesFetched = ['/index.html', '/functions.js', '/style.css', '/settings/settings-v8.2.0.json'].every(p => srv.state.requests.includes(p));
    check(`${tag} offline: a deploy installs a new cache with fresh app files and the page reloads into the new version`, updated && afterDeploy.names.length === 1 && afterDeploy.names[0] === 'app-cache-deploy2' && appFilesFetched, { updated, afterDeploy, appFilesFetched });
    check(`${tag} offline: the deploy carries every built-in DFU file over without downloading it again`, afterDeploy.binaries === manifestFiles && downloaded === 0, { binaries: afterDeploy.binaries, manifestFiles, downloaded });
  } finally {
    await srv.close().catch(() => null);
  }
}

try {
  for (const page of (process.env.ONLY ? [`/${process.env.ONLY}.html`] : ['/composer.html', '/index.html'])) {
    const tag = `[${page.slice(1, -5)} ${ios ? 'ios' : mobile ? 'mobile' : 'desktop'}]`;
    const scenarios = [fixInterval, nightInterval, minSatellites, coordinate, utcHour, listInterval, exportPath, vhfPreview, gpsViews];
    if (page === '/index.html') scenarios.push(applyFlow, applyMismatch, importSelect, importBleAdv, bleAdvOff, overlayScroll, cmdqEnable, autoLocationTime, satelliteSend, satelliteModemCheck, gpsReset, deviceMac, scanPicker, noBluetoothNote, featuresCard, actionsImport, dfuReconnect, dfuList, dfuVersion, lp0Offload, newLogsDownload, flashLogStream, dfuPage, offlineCache);
    for (const scenario of scenarios.filter(f => !process.env.SCENARIO || process.env.SCENARIO.split(',').includes(f.name))) {
      await loadPage(page);
      try { await scenario(tag, page); } catch (error) { check(`${tag} ${scenario.name}`, false, { error: error.message }); }
    }
  }
} catch (error) { console.error('ERROR', error.message); die(3); }
const failed = results.filter(r => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed (${ios ? 'ios' : mobile ? 'mobile' : 'desktop'})`);
die(failed ? 1 : 0);
