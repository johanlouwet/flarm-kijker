// The screen, Bluetooth, sound and recordings. The calculations are in flarm.js.
'use strict';
const $ = id => document.getElementById(id);
const { Tracker, Sim } = Flarm;

// ---------- settings ----------
const settings = Object.assign({ maxClimb: 5, near: 3, sound: true, speak: true, range: 3 }, load());
function load() { try { return JSON.parse(localStorage.getItem('settings')) || {}; } catch { return {}; } }
function save() { try { localStorage.setItem('settings', JSON.stringify(settings)); } catch { /* private mode */ } }
for (const id of ['maxClimb', 'near']) {
  $(id).value = settings[id];
  $(id).addEventListener('change', () => {
    const v = parseFloat($(id).value);
    if (v >= Number($(id).min) && v <= Number($(id).max)) settings[id] = v;
    $(id).value = settings[id];
    tracker.maxClimb = settings.maxClimb;
    save();
  });
}
for (const id of ['sound', 'speak']) {
  $(id).checked = settings[id];
  $(id).addEventListener('change', () => { settings[id] = $(id).checked; save(); });
}

// ---------- one stream of lines, from Bluetooth, a file or the demo ----------
const tracker = new Tracker(settings.maxClimb);
let source = 'none';           // none, ble, play
let clockNow = () => performance.now() / 1000;
let rawLines = [], paused = false, lastLineAt = 0;

function onLine(line, t) {
  if (!line.trim()) return;
  tracker.handle(line, t);
  lastLineAt = performance.now();
  rawLines.push(line.trim());
  if (rawLines.length > 200) rawLines = rawLines.slice(-150);
  if (source === 'ble') recordLine(line.trim());
}

function restart(kind) {
  tracker.reset();
  rawLines = [];
  known.clear();
  spokenId = null;
  source = kind;
}

// ---------- Bluetooth ----------
const SERVICE = 0xFFE0, DATA = 0xFFE1;
let device = null, wanted = false, buffer = '';
const decoder = new TextDecoder();

function setState(text) { $('state').textContent = text; }

$('connect').addEventListener('click', async () => {
  startAudio();
  if (wanted) {
    wanted = false;
    if (device && device.gatt.connected) device.gatt.disconnect();
    $('connect').textContent = 'Verbind';
    setState('Niet verbonden');
    if (source === 'ble') source = 'none';
    return;
  }
  if (!navigator.bluetooth) { setState('Deze browser kan geen Bluetooth. Gebruik Chrome op Android.'); return; }
  try {
    device = await navigator.bluetooth.requestDevice({ filters: [{ name: 'NanoLogger' }, { services: [SERVICE] }], optionalServices: [SERVICE] });
  } catch (e) {
    setState(e.name === 'NotFoundError' ? 'Geen toestel gekozen' : 'Bluetooth lukt niet: ' + e.message);
    return;
  }
  stopPlay();
  restart('ble');
  wanted = true;
  $('connect').textContent = 'Stop';
  device.removeEventListener('gattserverdisconnected', onLost);
  device.addEventListener('gattserverdisconnected', onLost);
  keepAwake();
  link();
});

async function link() {
  for (let wait = 1; wanted; wait = Math.min(wait * 2, 10)) {
    try {
      setState('Verbinden…');
      const server = await device.gatt.connect();
      const data = await (await server.getPrimaryService(SERVICE)).getCharacteristic(DATA);
      buffer = '';
      data.addEventListener('characteristicvaluechanged', onData);
      await data.startNotifications();
      if (wanted) setState('Verbonden');
      return;
    } catch {
      if (!wanted) return;
      setState('Geen verbinding, ik probeer opnieuw');
      await new Promise(r => setTimeout(r, wait * 1000));
    }
  }
}

function onLost() { if (wanted) { signal(1); link(); } }

function onData(e) {
  buffer += decoder.decode(e.target.value, { stream: true });
  const parts = buffer.split('\n');
  buffer = parts.pop().slice(-400);
  for (const p of parts) onLine(p, clockNow());
}

// ---------- screen stays on ----------
let lock = null;
async function keepAwake() {
  try { lock = await navigator.wakeLock.request('screen'); } catch { /* not allowed, for example low battery */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && (wanted || source === 'play')) keepAwake();
});

// ---------- sound ----------
let audio = null;
function startAudio() {
  try { audio = audio || new AudioContext(); audio.resume(); } catch { /* no sound */ }
}
function signal(beeps, pitch = 880) {
  if (!settings.sound) return;
  if (navigator.vibrate) navigator.vibrate(Array(beeps).fill([200, 100]).flat());
  if (!audio) return;
  for (let i = 0; i < beeps; i++) {
    const o = audio.createOscillator(), g = audio.createGain(), at = audio.currentTime + i * 0.25;
    o.frequency.value = pitch;
    g.gain.setValueAtTime(0.4, at);
    g.gain.exponentialRampToValueAtTime(0.001, at + 0.2);
    o.connect(g).connect(audio.destination);
    o.start(at);
    o.stop(at + 0.2);
  }
}
function say(text) {
  if (!settings.speak || !window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'nl-BE';
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ---------- words ----------
const nl = (v, d = 1) => v.toFixed(d).replace('.', ',');
const climbText = c => c.avg === null ? '–' : (c.est ? '~' : '') + (c.avg > 0 ? '+' : '') + nl(c.avg);
const distText = m => m < 1000 ? Math.round(m / 10) * 10 + ' m' : nl(m / 1000) + ' km';
function vertText(v) {
  if (v === null) return 'hoogte onbekend';
  const m = Math.round(Math.abs(v) / 10) * 10;
  return m === 0 ? 'even hoog' : m + ' m ' + (v > 0 ? 'hoger' : 'lager');
}
function sideText(x) {
  if (x.rel === null) return x.a.bearing === null ? 'richting onbekend' : Math.round(x.a.bearing) + '° vanaf noord';
  const r = Math.abs(x.rel), side = x.rel < 0 ? 'links' : 'rechts';
  if (r <= 15) return 'recht voor';
  if (r >= 165) return 'recht achter';
  return side + (r < 75 ? ' voor' : r > 105 ? ' achter' : '') + ', ' + x.clock + ' uur';
}

// ---------- draw ----------
const RANGES = [1, 2, 3, 5, 10, 20];
$('less').addEventListener('click', () => zoom(-1));
$('more').addEventListener('click', () => zoom(1));
function zoom(step) {
  const i = Math.max(0, Math.min(RANGES.length - 1, RANGES.indexOf(settings.range) + step));
  settings.range = RANGES[i];
  save();
  draw();
}

function radar(list, t) {
  const c = $('radar'), w = c.clientWidth, d = window.devicePixelRatio || 1;
  if (!w) return;
  const h = Math.min(w, 440);
  c.style.height = h + 'px';
  if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = Math.round(w * d); c.height = Math.round(h * d); }
  const g = c.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0);
  g.clearRect(0, 0, w, h);
  const cx = w / 2, cy = h / 2, ring = h / 2 - 12, R = ring - 16;
  const p = tracker.pflau && t - tracker.pflau.t < 3 ? tracker.pflau : null;

  // the twelve lights a FLARM display has, from the bearing in PFLAU
  const lit = p && p.rel !== null ? Math.floor(((p.rel + 375) % 360) / 30) : -1;
  for (let i = 0; i < 12; i++) {
    const a = i * Math.PI / 6;
    g.beginPath();
    g.arc(cx + ring * Math.sin(a), cy - ring * Math.cos(a), i === lit ? 11 : 5, 0, 7);
    g.fillStyle = i === lit ? '#d00000' : '#b0b0b0';
    g.fill();
  }
  g.strokeStyle = '#999';
  g.lineWidth = 1;
  for (const f of [0.5, 1]) { g.beginPath(); g.arc(cx, cy, R * f, 0, 7); g.stroke(); }
  g.fillStyle = '#000';
  g.font = '600 14px system-ui, sans-serif';
  g.textAlign = 'left';
  g.fillText(settings.range + ' km', 2, h - 6);
  const own = tracker.track(t);
  g.fillText(own === null ? 'Noord boven' : 'Neus boven', 2, 16);

  // ourselves
  g.lineWidth = 4;
  g.strokeStyle = '#000';
  g.beginPath();
  g.moveTo(cx, cy - 13); g.lineTo(cx, cy + 13);
  g.moveTo(cx - 17, cy - 3); g.lineTo(cx + 17, cy - 3);
  g.moveTo(cx - 6, cy + 12); g.lineTo(cx + 6, cy + 12);
  g.stroke();

  for (const x of [...list].reverse()) {
    if (x.a.bearing === null) continue;
    const a = (x.rel === null ? x.a.bearing : x.rel) * Math.PI / 180;
    const far = x.a.dist > settings.range * 1000;
    const r = far ? R : R * x.a.dist / (settings.range * 1000);
    const px = cx + r * Math.sin(a), py = cy - r * Math.cos(a), best = x.id === tracker.bestId;
    g.globalAlpha = x.age > 5 ? 0.4 : 1;
    g.fillStyle = x.a.alarm ? '#d00000' : best ? '#006b2d' : '#000';
    g.beginPath();
    g.arc(px, py, best ? 10 : 7, 0, 7);
    if (far) { g.lineWidth = 3; g.strokeStyle = g.fillStyle; g.stroke(); } else g.fill();
    const left = px > w * 0.65;
    g.textAlign = left ? 'right' : 'left';
    g.font = '700 16px system-ui, sans-serif';
    const text = x.c.avg === null ? x.id : climbText(x.c);
    g.lineWidth = 4;
    g.strokeStyle = '#fff';
    g.strokeText(text, px + (left ? -14 : 14), py + 6);
    g.fillText(text, px + (left ? -14 : 14), py + 6);
    g.globalAlpha = 1;
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function arrow(x) {
  const ns = 'http://www.w3.org/2000/svg', s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '-20 -20 40 40');
  s.setAttribute('aria-hidden', 'true');
  if (x.rel !== null) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M0 -17 L12 13 L0 6 L-12 13 Z');
    p.setAttribute('transform', `rotate(${x.rel.toFixed(0)})`);
    s.append(p);
  }
  return s;
}

function draw() {
  const t = clockNow();
  const list = tracker.list(t);
  announce(list, t);

  if ($('traffic').classList.contains('show')) {
    const b = list.find(x => x.id === tracker.bestId);
    $('best').className = b ? 'yes' : '';
    $('best').firstElementChild.textContent = b ? climbText(b.c) + ' m/s' : 'Geen thermiek';
    $('best').lastElementChild.textContent = b ? `${sideText(b)} · ${distText(b.a.dist)} · ${vertText(b.a.vert)}` : 'Nog geen toestel dat cirkelt en stijgt';
    const p = tracker.pflau;
    const alarm = p && t - p.t < 3 && p.alarm > 0;
    $('alarm').style.display = alarm ? 'block' : 'none';
    if (alarm) $('alarm').textContent = 'FLARM-ALARM ' + p.alarm + (p.rel === null ? '' : p.rel < 0 ? ' · links' : p.rel > 0 ? ' · rechts' : ' · recht voor') + ' · kijk naar buiten';
    radar(list, t);
    const silent = source !== 'none' && performance.now() - lastLineAt > 5000;
    const flarm = p && t - p.t < 5;
    $('count').textContent = source === 'none' ? 'Druk op Verbind, of probeer de demo bij Opnames.'
      : silent ? 'Er komt niets binnen.'
      : !flarm && !list.length ? 'Het kastje is verbonden, maar er komt geen FLARM-data binnen.'
      : list.length === 1 ? '1 toestel' : list.length + ' toestellen';
    $('list').replaceChildren(...list.map(x => {
      const li = el('li', (x.id === tracker.bestId ? 'best' : '') + (x.age > 5 ? ' old' : ''));
      const mid = el('div');
      mid.append(el('span', 'where', `${distText(x.a.dist)}, ${vertText(x.a.vert)}`), el('small', '', sideText(x)), el('small', '', `${x.id} · ${x.c.why}`));
      li.append(el('div', 'climb' + (x.c.ok ? '' : ' no'), climbText(x.c)), mid, arrow(x));
      return li;
    }));
  }

  if ($('data').classList.contains('show')) {
    const s = tracker.sides;
    $('uLeft').textContent = s.pflau.left; $('uRight').textContent = s.pflau.right;
    $('aLeft').textContent = s.pflaa.left; $('aRight').textContent = s.pflaa.right;
    $('verdict').textContent = verdict(s);
    const p = tracker.pflau;
    $('last').textContent = !p ? 'Nog geen PFLAU-bericht.' : 'Laatste richting in PFLAU: ' + (p.rel === null ? 'leeg' : p.rel + '° (' + (p.rel < 0 ? 'links' : p.rel > 0 ? 'rechts' : 'recht voor') + ')');
    $('types').textContent = tracker.lines ? `${tracker.lines} regels, ${tracker.bad} onleesbaar. ` + Object.entries(tracker.types).map(([k, v]) => `${k}: ${v}`).join(', ') : 'Nog niets.';
    if (!paused) $('raw').textContent = rawLines.slice(-60).reverse().join('\n');
  }
  recInfo();
}

function verdict(s) {
  if (s.compared < 10) return 'Nog te weinig gegevens. Er moet een toestel duidelijk links of rechts zitten.';
  if (s.differ / s.compared > 0.3) return `PFLAU en PFLAA spreken elkaar tegen (${s.differ} van ${s.compared}). De richting in de data klopt dan niet: de fout zit vóór het display.`;
  if (!s.pflaa.left || !s.pflau.left) return 'De berichten kloppen met elkaar, maar er zat nog geen toestel links. Wacht daarop.';
  return 'De data is goed: links en rechts kloppen in beide berichten. Toont het display toch alles rechts, dan zit de fout in het display of zijn instelling.';
}

// ---------- alerts ----------
const known = new Map();       // id -> last time within range
let spokenId = null, spokenAt = -1e9;
function announce(list, t) {
  let fresh = 0;
  for (const x of list) {
    if (x.age > 5 || x.a.dist > settings.near * 1000) continue;
    if (!known.has(x.id) || t - known.get(x.id) > 60) fresh++;
    known.set(x.id, t);
  }
  if (fresh) signal(1);
  const b = list.find(x => x.id === tracker.bestId);
  if (b && b.id !== spokenId && t - spokenAt > 30) {
    spokenId = b.id;
    spokenAt = t;
    signal(2, 1320);
    say(`${list.length === 1 ? '1 toestel' : list.length + ' toestellen'}. Beste stijgen ${nl(b.c.avg)}, ${sideText(b)}, ${distText(b.a.dist).replace(' km', ' kilometer').replace(' m', ' meter')}, ${vertText(b.a.vert).replace(' m ', ' meter ')}.`);
  }
}

// ---------- recordings, kept in the phone and written every 2 seconds ----------
let db = null, session = null, pending = [];
const dbReady = new Promise(resolve => {
  const r = indexedDB.open('flarm', 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('sessions', { keyPath: 'id' });
    r.result.createObjectStore('chunks', { autoIncrement: true }).createIndex('session', 'session');
  };
  r.onsuccess = () => { db = r.result; resolve(); };
  r.onerror = () => resolve();
});
function tx(mode, work) {
  return new Promise((ok, fail) => {
    const x = db.transaction(['sessions', 'chunks'], mode), result = work(x.objectStore('sessions'), x.objectStore('chunks'));
    x.oncomplete = () => ok(result && result.result);
    x.onerror = x.onabort = () => fail(x.error);
  });
}

function recordLine(line) {
  if (!session) return;
  pending.push(new Date().toISOString() + ',' + line);
  session.lines++;
}
async function flush() {
  if (!session || !pending.length) return;
  const lines = pending, copy = { ...session };
  pending = [];
  try { await tx('readwrite', (s, c) => { s.put(copy); c.add({ session: copy.id, text: lines.join('\n') + '\n' }); }); }
  catch {
    pending = lines.concat(pending);
    $('recInfo').textContent = 'Bewaren lukt niet. Is het geheugen van je gsm vol?';
  }
}
setInterval(flush, 2000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

function recInfo() {
  $('record').textContent = session ? 'Stop opname' : 'Start opname';
  $('record').className = session ? 'on' : 'main';
  if (session) $('recInfo').textContent = source === 'ble' ? session.lines + ' regels' : 'Wacht op verbinding';
}
$('record').addEventListener('click', async () => {
  await dbReady;
  if (!db) { $('recInfo').textContent = 'Deze browser kan niets bewaren.'; return; }
  if (session) {
    await flush();
    session = null;
    $('recInfo').textContent = '';
    showFiles();
  } else {
    session = { id: Date.now(), lines: 0 };
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
  }
  recInfo();
});

async function textOf(id) {
  const all = await tx('readonly', (s, c) => c.index('session').getAll(id));
  return all.map(x => x.text).join('');
}
async function showFiles() {
  await dbReady;
  if (!db) return;
  const all = await tx('readonly', s => s.getAll());
  $('files').replaceChildren(...all.filter(x => !session || x.id !== session.id).reverse().map(x => {
    const d = new Date(x.id), p = n => String(n).padStart(2, '0');
    const name = `flarm_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.txt`;
    const li = el('li'), row = el('div', 'row');
    const get = el('button', '', 'Downloaden'), play = el('button', '', 'Afspelen'), del = el('button', '', 'Wissen');
    get.onclick = async () => {
      const a = el('a');
      a.href = URL.createObjectURL(new Blob([await textOf(x.id)], { type: 'text/plain' }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    };
    play.onclick = async () => playText(await textOf(x.id), name);
    del.onclick = async () => {
      if (del.textContent === 'Wissen') {
        del.textContent = 'Zeker wissen?';
        setTimeout(() => { del.textContent = 'Wissen'; }, 4000);
        return;
      }
      await tx('readwrite', (s, c) => {
        s.delete(x.id);
        c.index('session').openKeyCursor(IDBKeyRange.only(x.id)).onsuccess = e => {
          const k = e.target.result;
          if (k) { c.delete(k.primaryKey); k.continue(); }
        };
      });
      showFiles();
    };
    row.append(get, play, del);
    li.append(el('strong', '', name), el('div', '', x.lines + ' regels'), row);
    return li;
  }));
}

// ---------- replay ----------
let timer = null;
function stopPlay() {
  clearInterval(timer);
  timer = null;
  clockNow = () => performance.now() / 1000;
  if (source === 'play') { restart('none'); setState('Niet verbonden'); }
}
function beginPlay(label) {
  startAudio();
  if (wanted) $('connect').click();
  stopPlay();
  restart('play');
  setState(label);
  keepAwake();
  tab('traffic');
}

// lines look like "<time>,<line>": milliseconds from the SD card, or a date from this app
function playText(text, name) {
  const items = [];
  for (const l of text.split(/\r?\n/)) {
    const m = l.match(/^([^,]+),(.*)$/);
    if (!m) continue;
    const t = /^\d+$/.test(m[1]) ? Number(m[1]) / 1000 : Date.parse(m[1]) / 1000;
    if (!isNaN(t)) items.push([t, m[2]]);
  }
  if (!items.length) { setState('Geen FLARM-regels in dit bestand'); return; }
  beginPlay('Afspelen: ' + name);
  const t0 = items[0][0], began = performance.now() / 1000;
  clockNow = () => t0 + performance.now() / 1000 - began;
  let i = 0;
  timer = setInterval(() => {
    while (i < items.length && items[i][0] <= clockNow()) { onLine(items[i][1], items[i][0]); i++; }
    if (i >= items.length) { clearInterval(timer); setState('Afspelen klaar: ' + name); }
  }, 100);
}
$('open').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (f) playText(await f.text(), f.name);
  e.target.value = '';
});

function demo(ahead = 0) {
  beginPlay('Demo, verzonnen verkeer');
  const sim = new Sim(), began = performance.now() / 1000;
  clockNow = () => ahead + performance.now() / 1000 - began;
  let next = 0;
  const run = () => { for (; next <= clockNow(); next++) for (const l of sim.step(next)) onLine(l, next); };
  run();
  timer = setInterval(run, 200);
}
$('demo').addEventListener('click', () => demo());
$('stop').addEventListener('click', stopPlay);

// ---------- tabs and the rest ----------
function tab(name) {
  for (const s of document.querySelectorAll('section')) s.classList.toggle('show', s.id === name);
  for (const b of document.querySelectorAll('nav button')) b.setAttribute('aria-selected', b.dataset.tab === name);
  if (name === 'records') showFiles();
  draw();
}
for (const b of document.querySelectorAll('nav button')) b.addEventListener('click', () => tab(b.dataset.tab));
$('pause').addEventListener('click', () => { paused = !paused; $('pause').textContent = paused ? 'Ga verder' : 'Pauzeer'; });
$('clear').addEventListener('click', () => { tracker.reset(); rawLines = []; draw(); });
addEventListener('resize', draw);
setInterval(draw, 500);
draw();
// index.html#demo opens in the demo, already a minute on its way
if (location.hash.startsWith('#demo')) { demo(60); tab(location.hash.split('-')[1] || 'traffic'); }
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js');
