import { parseInput } from './parse.js';
import { probe, Downloader } from './downloader.js';
import { createStorage, supportsDisk } from './storage.js';
import { drawGrid, drawStrip, drawSpark } from './viz.js';

const $ = (id) => document.getElementById(id);
const fmtBytes = (n) => {
  if (n == null) return '–';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
};
const fmtTime = (s) => {
  if (!isFinite(s)) return '–';
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};

let req = null, info = null, dl = null, history = [], lastSpark = 0;

function log(msg) {
  const el = $('log');
  el.textContent += `${new Date().toLocaleTimeString()}  ${msg}\n`;
  el.scrollTop = el.scrollHeight;
}

$('analyze').onclick = async () => {
  $('warnings').innerHTML = '';
  $('msg').textContent = '';
  try {
    req = parseInput($('input').value);
  } catch (e) { $('msg').textContent = e.message; return; }
  for (const w of req.warnings) $('warnings').insertAdjacentHTML('beforeend', `<li>${w.replace(/</g, '&lt;')}</li>`);
  $('analyze').disabled = true;
  $('msg').textContent = 'Contacting server…';
  try {
    info = await probe(req);
  } catch (e) {
    $('msg').textContent = `Could not reach the file: ${e.message}. The server probably blocks cross-origin requests (CORS).`;
    $('analyze').disabled = false;
    return;
  }
  $('analyze').disabled = false;
  $('msg').textContent = '';
  showJob();
};

function showJob() {
  dl = null; history = [];
  $('log').textContent = '';
  $('job').classList.remove('hidden');
  $('fname').textContent = info.name;
  const notes = [fmtBytes(info.size), info.type];
  if (!info.ranges) notes.push('server does not support ranges: single connection');
  else notes.push('ranges supported');
  if (info.size == null) notes.push('size unknown (server must expose Content-Length / Content-Range via CORS)');
  $('meta').textContent = notes.join(' · ');
  $('start').classList.remove('hidden');
  $('start').disabled = false;
  $('start').textContent = supportsDisk() ? 'Choose folder & start' : 'Start';
  $('pause').classList.add('hidden');
  $('cancel').classList.add('hidden');
  $('where').textContent = supportsDisk() ? '' : 'This browser cannot write to a folder you pick. Parts are kept in browser storage and the merged file is downloaded at the end.';
  $('bar-fill').style.width = '0';
  $('bar-text').textContent = '0%';
  setStats({});
}

$('start').onclick = async () => {
  if (dl && dl.status === 'paused') return resume();
  // Must run inside this click: the folder picker needs a user gesture.
  let storage;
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
  $('start').classList.add('hidden');
  $('pause').classList.remove('hidden');
  $('cancel').classList.remove('hidden');
  run();
};

function resume() {
  dl.keepParts = $('keep').checked;
  $('start').classList.add('hidden');
  $('pause').classList.remove('hidden');
  run();
}

function run() {
  dl.start().then(() => {
    if (dl.status === 'paused') { $('pause').classList.add('hidden'); $('start').classList.remove('hidden'); $('start').textContent = 'Resume'; }
    if (dl.status === 'error') {
      log(dl.error);
      $('pause').classList.add('hidden'); $('start').classList.remove('hidden'); $('start').textContent = 'Retry';
      dl.status = 'paused';
    }
    if (dl.status === 'done') {
      $('pause').classList.add('hidden'); $('cancel').classList.add('hidden');
      $('where').textContent = `Saved to ${dl.savedTo}`;
    }
  });
}

$('pause').onclick = () => dl?.pause();
$('cancel').onclick = async () => {
  if (!dl || !confirm('Cancel and delete the downloaded parts?')) return;
  await dl.cancel();
  showJob();
};

function clamp(v, lo, hi, d) { v = parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; }

function setStats({ speed, downloaded, total, doneCount, pieces, status, eta }) {
  $('s-speed').textContent = speed != null ? `${fmtBytes(speed)}/s` : '–';
  $('s-done').textContent = downloaded != null ? `${fmtBytes(downloaded)}${total ? ' / ' + fmtBytes(total) : ''}` : '–';
  $('s-eta').textContent = eta != null ? fmtTime(eta) : '–';
  $('s-pieces').textContent = pieces != null ? `${doneCount} / ${pieces}` : '–';
  $('s-status').textContent = status ?? 'ready';
}

// Render loop: the engine mutates state, we paint at display rate.
function frame(t) {
  requestAnimationFrame(frame);
  if ($('job').classList.contains('hidden') || !info) return;
  const pieces = dl ? dl.pieces : null;
  if (!pieces) {
    return;
  }
  const total = info.size;
  const speed = dl.status === 'downloading' ? dl.speed() : 0;
  const done = Math.min(dl.downloaded, total ?? Infinity);
  let pct = total ? (done / total) * 100 : 0;
  let status = dl.status;
  if (dl.status === 'merging') {
    pct = 100; status = `merging ${dl.merge.done}/${dl.merge.total}`;
  }
  $('bar-fill').style.width = `${pct}%`;
  $('bar-text').textContent = total ? `${pct.toFixed(1)}%` : fmtBytes(dl.downloaded);
  setStats({
    speed, downloaded: dl.downloaded, total, doneCount: dl.doneCount, pieces: pieces.length, status,
    eta: total && speed > 0 ? (total - dl.downloaded) / speed : null,
  });
  if (t - lastSpark > 500 && dl.status === 'downloading') {
    lastSpark = t; history.push(speed); if (history.length > 120) history.shift();
  }
  drawGrid($('grid'), pieces, t);
  drawStrip($('strip'), pieces, total, t);
  drawSpark($('spark'), history);
}
requestAnimationFrame(frame);
