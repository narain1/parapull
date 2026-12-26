import { parseInput } from './parse.js';
import { probe, Downloader, planPieces, PIECE } from './downloader.js';
import { createStorage, supportsDisk } from './storage.js';
import { drawGrid, drawTimeline, drawStrip, drawSpark, hitGrid, hitTimeline, hue } from './viz.js';

const $ = (id) => document.getElementById(id);
const fmtBytes = (n) => {
  if (n == null || !isFinite(n)) return '–';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || !i ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (s == null || !isFinite(s)) return '–';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};
const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const clamp = (v, lo, hi, d) => { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

let req = null, info = null, dl = null, preview = [];
let view = 'grid';
let history = [], lastSample = 0, lastConnBytes = [], connSpeed = [], retries = 0;
let lanes = [];

function log(msg) {
  const el = $('log');
  el.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}
function notice(text, kind = 'error') {
  const el = $('msg');
  el.textContent = text; el.className = `notice ${kind}`;
  el.classList.toggle('hidden', !text);
}

// ------------------------------------------------------------ analyze
$('analyze').onclick = async () => {
  $('warnings').innerHTML = '';
  notice('');
  try { req = parseInput($('input').value); }
  catch (e) { notice(e.message); return; }
  for (const w of req.warnings) $('warnings').insertAdjacentHTML('beforeend', `<li>${esc(w)}</li>`);
  $('analyze').disabled = true; $('analyze').textContent = 'Contacting…';
  try { info = await probe(req); }
  catch (e) {
    notice(`Could not reach the file: ${e.message}. The server probably blocks cross-origin requests (CORS).`);
    return;
  } finally { $('analyze').disabled = false; $('analyze').textContent = 'Analyze'; }
  showJob();
};

function chip(text, kind = '') { return `<span class="chip ${kind}">${esc(text)}</span>`; }

function rebuildPreview() { preview = planPieces(info.size, info.ranges, Number($('piece').value)); }
$('piece').onchange = () => { if (info && !dl) rebuildPreview(); };

function showJob() {
  dl = null; history = []; retries = 0; lanes = [];
  rebuildPreview();
  $('log').textContent = '';
  $('lanes').innerHTML = '';
  $('job').classList.remove('hidden');
  $('fname').textContent = info.name;
  $('meta').innerHTML = [
    chip(fmtBytes(info.size)), chip(info.type.split(';')[0]),
    info.ranges ? chip(`parallel ranges · size via ${info.sizeSource}`, 'good') : chip('no range support: 1 connection', 'warn'),
    info.size == null ? chip('size unknown (hidden by CORS)', 'warn') : chip(`${preview.length} piece${preview.length > 1 ? 's' : ''}`),
  ].join('');
  $('start').classList.remove('hidden');
  $('start').textContent = supportsDisk() ? 'Choose folder & start' : 'Start';
  $('pause').classList.add('hidden'); $('cancel').classList.add('hidden');
  $('where').textContent = supportsDisk() ? '' :
    'This browser cannot write to a folder you pick. Parts stay in browser storage and the merged file is downloaded at the end.';
  $('job').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ------------------------------------------------------------ run
$('start').onclick = async () => {
  if (dl && dl.status === 'paused') { dl.keepParts = $('keep').checked; return run(); }
  let storage; // must happen inside this click: the folder picker needs a user gesture
  try { storage = await createStorage(info.name); }
  catch (e) { if (e.name !== 'AbortError') log(`Storage error: ${e.message}`); return; }
  $('where').textContent = `Parts folder: ${storage.label}`;
  dl = new Downloader({
    req, info, storage,
    connections: clamp($('conns').value, 1, 32, 8),
    pieceSize: Number($('piece').value),
    retries: clamp($('retries').value, 0, 20, 5),
    onLog: log,
  });
  dl.keepParts = $('keep').checked;
  buildLanes(dl.connections);
  history = []; retries = 0; lastConnBytes = new Array(dl.connections).fill(0); connSpeed = new Array(dl.connections).fill(0);
  $('cancel').classList.remove('hidden');
  run();
};

function run() {
  $('start').classList.add('hidden'); $('pause').classList.remove('hidden');
  dl.start().then(() => {
    $('pause').classList.add('hidden');
    if (dl.status === 'paused' || dl.status === 'error') {
      if (dl.status === 'error') { log(dl.error); notice(dl.error); dl.status = 'paused'; }
      $('start').classList.remove('hidden');
      $('start').textContent = dl.error ? 'Retry' : 'Resume';
    } else if (dl.status === 'done') {
      $('cancel').classList.add('hidden');
      $('where').textContent = `Saved to ${dl.savedTo}`;
      notice(`Done. Saved to ${dl.savedTo}`, 'info');
    }
  });
}

$('pause').onclick = () => dl?.pause();
$('cancel').onclick = async () => {
  if (!dl || !confirm('Cancel and delete the downloaded parts?')) return;
  await dl.cancel();
  notice('');
  showJob();
};

// ------------------------------------------------------------ view tabs + tooltip
document.querySelectorAll('.tab').forEach((b) => {
  b.onclick = () => {
    view = b.dataset.view;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
  };
});

const viz = $('viz'), tip = $('tip');
viz.addEventListener('mousemove', (ev) => {
  const r = viz.getBoundingClientRect(), x = ev.clientX - r.left, y = ev.clientY - r.top;
  let html = '';
  if (view === 'grid') {
    const p = hitGrid(x, y, dl?.pieces ?? preview);
    if (p) {
      const st = ['pending', 'downloading', 'done', 'retrying'][p.state];
      html = `<b>Piece ${p.i + 1}</b> · ${st}${p.state === PIECE.ACTIVE ? ` · conn #${p.conn + 1}` : ''}<br>` +
        `${fmtBytes(p.start)} – ${p.end != null ? fmtBytes(p.end + 1) : '?'}` +
        (p.state === PIECE.ACTIVE && p.size ? `<br>${Math.round((p.got / p.size) * 100)}%` : '');
    }
  } else {
    const e = hitTimeline(x, y);
    if (e) {
      const dur = ((e.t1 ?? performance.now()) - e.t0) / 1000;
      html = `<b>Piece ${e.i + 1}</b> · conn #${e.conn + 1}<br>${dur.toFixed(2)}s · ${e.t1 == null ? 'in progress' : e.ok ? 'ok' : 'failed'}`;
    }
  }
  tip.classList.toggle('hidden', !html);
  if (html) {
    tip.innerHTML = html;
    tip.style.left = `${Math.min(x + 14, r.width - tip.offsetWidth - 4)}px`;
    tip.style.top = `${y + 14}px`;
  }
});
viz.addEventListener('mouseleave', () => tip.classList.add('hidden'));

// ------------------------------------------------------------ connection lanes
function buildLanes(n) {
  $('lanes').innerHTML = '';
  lanes = Array.from({ length: n }, (_, c) => {
    const el = document.createElement('div');
    el.className = 'lane idle';
    el.innerHTML = `<span class="dot" style="background:hsl(${hue(c)} 90% 60%)"></span><span class="name">#${c + 1} · idle</span><span class="spd">–</span><div class="track"><div style="background:hsl(${hue(c)} 90% 60%)"></div></div>`;
    $('lanes').append(el);
    return { el, name: el.children[1], spd: el.children[2], bar: el.querySelector('.track div') };
  });
}

function updateLanes() {
  if (!dl) return;
  const act = new Map();
  for (const p of dl.pieces) if (p.state === PIECE.ACTIVE) act.set(p.conn, p);
  lanes.forEach((l, c) => {
    const p = act.get(c);
    l.el.classList.toggle('idle', !p);
    l.name.textContent = p ? `#${c + 1} · piece ${p.i + 1}` : `#${c + 1} · idle`;
    l.spd.textContent = p && connSpeed[c] ? `${fmtBytes(connSpeed[c])}/s` : '–';
    l.bar.style.width = p && p.size ? `${(p.got / p.size) * 100}%` : '0%';
  });
}

// ------------------------------------------------------------ render loop
function setText(id, v) { const el = $(id); if (el.textContent !== v) el.textContent = v; }

function frame(t) {
  requestAnimationFrame(frame);
  if (!info || $('job').classList.contains('hidden')) return;
  const pieces = dl ? dl.pieces : preview;
  const total = info.size;

  if (dl && t - lastSample > 500) {
    const dt = (t - lastSample) / 1000; lastSample = t;
    dl.connBytes.forEach((b, c) => { connSpeed[c] = (b - lastConnBytes[c]) / dt; lastConnBytes[c] = b; });
    if (dl.status === 'downloading') { history.push(dl.speed()); if (history.length > 120) history.shift(); }
    retries = dl.timeline.reduce((n, e) => n + (e.t1 != null && !e.ok ? 1 : 0), 0);
    updateLanes();
  }

  const downloaded = dl ? dl.downloaded : 0;
  const speed = dl && dl.status === 'downloading' ? dl.speed() : 0;
  let pct = total ? Math.min(100, (downloaded / total) * 100) : 0;
  let status = dl ? dl.status : 'ready';
  if (dl?.status === 'merging') { pct = 100; status = `merging ${dl.merge.done}/${dl.merge.total}`; }
  if (dl?.status === 'done') pct = 100;

  $('ring').style.strokeDashoffset = String(100 - pct);
  setText('pct', total ? `${pct.toFixed(pct === 100 ? 0 : 1)}%` : fmtBytes(downloaded));
  setText('s-status', status);
  setText('s-speed', dl ? `${fmtBytes(speed)}/s` : '–');
  setText('s-done', dl ? `${fmtBytes(downloaded)}${total ? ' / ' + fmtBytes(total) : ''}` : '–');
  setText('s-eta', dl && total && speed > 0 ? fmtTime((total - downloaded) / speed) : '–');
  setText('s-pieces', `${dl ? dl.doneCount : 0} / ${pieces.length}`);
  const t0 = dl?.timeline[0]?.t0;
  setText('s-elapsed', t0 != null ? fmtTime(((dl.status === 'downloading' || dl.status === 'merging' ? performance.now() : dl.tEnd ?? performance.now()) - t0) / 1000) : '–');
  setText('s-retries', String(retries));
  setText('peak', history.length ? `peak ${fmtBytes(Math.max(...history))}/s` : '');

  if (view === 'grid') drawGrid(viz, pieces, t); else drawTimeline(viz, dl, t);
  drawStrip($('strip'), pieces, total, t);
  drawSpark($('spark'), history, fmtBytes);
}
requestAnimationFrame(frame);
