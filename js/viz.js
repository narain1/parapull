import { PIECE } from './downloader.js';

export const hue = (conn) => (205 + conn * 47) % 360;
const C = { pend: '#1a2133', pendEdge: 'rgba(255,255,255,.04)', done: '#2ee6a6', done2: '#1fb783', err: '#ff5d6c', grid: 'rgba(255,255,255,.06)', text: '#8893ac' };
const FONT = '11px system-ui, sans-serif';

function setup(canvas, cssHeight) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  canvas.style.height = cssHeight + 'px';
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(cssHeight * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(cssHeight * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, cssHeight);
  return { ctx, w, h: cssHeight };
}

function rr(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (r && ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
}

const activeColor = (conn, t, l = 58) => `hsl(${hue(conn)} 92% ${l + 8 * Math.sin(t / 220 + conn)}%)`;

function doneGradient(ctx, x, y, w, h) {
  const g = ctx.createLinearGradient(x, y, x, y + h);
  g.addColorStop(0, C.done); g.addColorStop(1, C.done2);
  return g;
}

// ---------------------------------------------------------------- block grid
let layout = { view: 'grid' };

export function drawGrid(canvas, pieces, sorted, cellBytes, total, t) {
  // One cell per fixed byte block of the file. A piece that was split shows as two colours inside a cell.
  const n = total && cellBytes ? Math.ceil(total / cellBytes) : pieces.length;
  const W = canvas.clientWidth;
  const maxH = 440;
  let cell = Math.min(40, Math.max(4, Math.floor(Math.sqrt((W * Math.min(maxH, W)) / n))));
  let cols = Math.max(1, Math.floor(W / cell));
  while (cell > 4 && Math.ceil(n / cols) * cell > maxH) { cell--; cols = Math.max(1, Math.floor(W / cell)); }
  const rows = Math.ceil(n / cols);
  const padX = Math.floor((W - cols * cell) / 2);
  const { ctx } = setup(canvas, rows * cell + 12);
  const gap = cell > 14 ? 3 : cell > 7 ? 2 : 1;
  const size = cell - gap;
  const rad = size > 10 ? 4 : size > 6 ? 2 : 0;
  layout = { view: 'grid', cell, cols, padX, padY: 6, n, cellBytes, total, sorted };

  let k = 0; // sweep pointer into sorted pieces
  for (let c = 0; c < n; c++) {
    const x = padX + (c % cols) * cell, y = 6 + Math.floor(c / cols) * cell;
    rr(ctx, x, y, size, size, rad);
    ctx.fillStyle = C.pend; ctx.fill();
    if (!total) { drawWholePiece(ctx, pieces[c], x, y, size, rad, t); continue; }

    const cs = c * cellBytes, ce = Math.min(total, cs + cellBytes), span = ce - cs;
    while (k < sorted.length && sorted[k].end < cs) k++;
    ctx.save(); rr(ctx, x, y, size, size, rad); ctx.clip();
    let waiting = null, active = null, flash = 0;
    for (let j = k; j < sorted.length && sorted[j].start < ce; j++) {
      const p = sorted[j];
      const a = Math.max(p.start, cs), b = Math.min(p.end + 1, ce);
      const px = x + ((a - cs) / span) * size, pw = ((b - a) / span) * size;
      if (p.state === PIECE.DONE) {
        ctx.fillStyle = doneGradient(ctx, x, y, size, size); ctx.fillRect(px, y, pw + .5, size);
        flash = Math.max(flash, 1 - (t - (p.doneAt ?? -1e9)) / 900);
      } else if (p.state === PIECE.ERROR) {
        ctx.fillStyle = C.err; ctx.globalAlpha = .55 + .45 * Math.sin(t / 120); ctx.fillRect(px, y, pw, size); ctx.globalAlpha = 1;
      } else if (p.state === PIECE.ACTIVE) {
        const fb = Math.min(b, p.start + p.got);
        if (fb > a) { ctx.fillStyle = activeColor(p.conn, t); ctx.fillRect(px, y, ((fb - a) / span) * size + .5, size); }
        if (fb < b && fb >= a) { // write head
          ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fillRect(x + ((fb - cs) / span) * size - 1, y, 2, size);
        }
        active ??= p;
      } else if (p.state === PIECE.CONNECTING) waiting ??= p;
    }
    if (flash > 0) { ctx.fillStyle = `rgba(255,255,255,${.75 * flash})`; ctx.fillRect(x, y, size, size); }
    ctx.restore();
    const edge = active ?? waiting;
    if (edge) {
      ctx.save();
      if (!active) { ctx.setLineDash([3, 3]); ctx.lineWidth = 1.5; ctx.strokeStyle = `hsla(${hue(edge.conn)} 90% 65% / ${.45 + .4 * Math.sin(t / 250)})`; }
      else { ctx.lineWidth = 1; ctx.strokeStyle = `hsla(${hue(edge.conn)} 95% 70% / .85)`; }
      rr(ctx, x + .75, y + .75, size - 1.5, size - 1.5, rad); ctx.stroke(); ctx.restore();
    }
  }
}

/** One cell = one piece (HLS segments, or a file of unknown size). */
function drawWholePiece(ctx, p, x, y, size, rad, t) {
  if (!p || p.state === PIECE.PENDING) return;
  if (p.state === PIECE.CONNECTING) {
    ctx.save(); ctx.setLineDash([3, 3]); ctx.lineWidth = 1.5;
    ctx.strokeStyle = `hsla(${hue(p.conn)} 90% 65% / ${.45 + .4 * Math.sin(t / 250)})`;
    rr(ctx, x + .75, y + .75, size - 1.5, size - 1.5, rad); ctx.stroke(); ctx.restore();
    return;
  }
  ctx.save(); rr(ctx, x, y, size, size, rad); ctx.clip();
  if (p.state === PIECE.DONE) {
    ctx.fillStyle = doneGradient(ctx, x, y, size, size); ctx.fillRect(x, y, size, size);
    const f = 1 - (t - (p.doneAt ?? -1e9)) / 900;
    if (f > 0) { ctx.fillStyle = `rgba(255,255,255,${.75 * f})`; ctx.fillRect(x, y, size, size); }
  } else if (p.state === PIECE.ERROR) {
    ctx.fillStyle = C.err; ctx.globalAlpha = .55 + .45 * Math.sin(t / 120); ctx.fillRect(x, y, size, size);
  } else {
    const sz = p.size ?? p.expect;
    const frac = sz ? Math.min(1, p.got / sz) : .5;
    ctx.fillStyle = activeColor(Math.max(0, p.conn), t); ctx.fillRect(x, y, size * frac, size);
  }
  ctx.restore();
  if (p.state === PIECE.ACTIVE) {
    ctx.strokeStyle = `hsla(${hue(p.conn)} 95% 70% / .85)`; ctx.lineWidth = 1;
    rr(ctx, x + .75, y + .75, size - 1.5, size - 1.5, rad); ctx.stroke();
  }
}

// ---------------------------------------------------------------- timeline (gantt)
export function drawTimeline(canvas, dl, t) {
  const conns = dl ? dl.connections : 1;
  const rowH = 20, top = 6, axisH = 22, left = 34;
  const { ctx, w, h } = setup(canvas, top + conns * rowH + axisH);
  const tl = dl?.timeline ?? [];
  layout = { view: 'timeline', rowH, top, left, conns, w, tl, t0: 0, span: 1 };
  ctx.font = FONT; ctx.textBaseline = 'middle';
  for (let c = 0; c < conns; c++) {
    const y = top + c * rowH;
    if (c % 2 === 0) { ctx.fillStyle = 'rgba(255,255,255,.025)'; ctx.fillRect(0, y, w, rowH); }
    ctx.fillStyle = `hsl(${hue(c)} 90% 65%)`; ctx.fillText(`#${c + 1}`, 8, y + rowH / 2);
  }
  if (!tl.length) { ctx.fillStyle = C.text; ctx.textAlign = 'center'; ctx.fillText('Start the download to see each connection over time', w / 2, h / 2); ctx.textAlign = 'left'; return; }

  const now = dl.status === 'downloading' ? performance.now() : (dl.tEnd ?? performance.now());
  const t0 = tl[0].t0, span = Math.max(1000, now - t0);
  layout.t0 = t0; layout.span = span;
  const X = (ms) => left + ((ms - t0) / span) * (w - left - 8);

  // axis
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].find((s) => (span / 1000) / s <= 10) ?? 3600;
  ctx.fillStyle = C.text; ctx.strokeStyle = C.grid; ctx.lineWidth = 1;
  for (let s = 0; s * 1000 <= span; s += step) {
    const x = Math.round(X(t0 + s * 1000)) + .5;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + conns * rowH); ctx.stroke();
    ctx.fillText(s >= 60 ? `${Math.floor(s / 60)}m${s % 60 ? ' ' + (s % 60) + 's' : ''}` : `${s}s`, x + 3, h - axisH / 2 + 2);
  }
  for (const e of tl) {
    const x0 = X(e.t0), x1 = X(e.t1 ?? now);
    const y = top + e.conn * rowH + 3, bh = rowH - 6;
    const bw = Math.max(1.5, x1 - x0 - 1);
    // waiting phase (request sent, no data yet): faint bar; data phase: solid
    const xd = e.tData != null ? X(e.tData) : (e.t1 != null && !e.ok ? x0 : x1);
    if (xd > x0 + 1) {
      rr(ctx, x0, y + 4, Math.max(1.5, xd - x0), bh - 8, 2);
      ctx.fillStyle = `hsla(${hue(e.conn)} 80% 60% / .28)`; ctx.fill();
    }
    if (e.tData != null || (e.t1 != null && !e.ok)) {
      const sx = e.tData != null ? xd : x0;
      rr(ctx, sx, y, Math.max(1.5, x1 - sx - 1), bh, bw > 6 ? 3 : 0);
      ctx.fillStyle = e.t1 == null ? activeColor(e.conn, t, 62) : e.ok ? `hsl(${hue(e.conn)} 75% 52%)` : C.err;
      ctx.fill();
    }
  }
}

/** Returns the pieces overlapping the hovered cell, and the cell's byte range. */
export function hitGrid(x, y, pieces) {
  if (layout.view !== 'grid') return null;
  const c = Math.floor((x - layout.padX) / layout.cell), r = Math.floor((y - layout.padY) / layout.cell);
  if (c < 0 || c >= layout.cols || r < 0) return null;
  const idx = r * layout.cols + c;
  if (idx >= layout.n) return null;
  if (!layout.total) return pieces[idx] ? { cs: pieces[idx].start, ce: null, list: [pieces[idx]] } : null;
  const cs = idx * layout.cellBytes, ce = Math.min(layout.total, cs + layout.cellBytes);
  return { cs, ce, list: layout.sorted.filter((p) => p.start < ce && p.end >= cs) };
}

export function hitTimeline(x, y) {
  if (layout.view !== 'timeline') return null;
  const { top, rowH, left, w, tl, t0, span, conns } = layout;
  const c = Math.floor((y - top) / rowH);
  if (c < 0 || c >= conns || x < left) return null;
  const ms = t0 + ((x - left) / (w - left - 8)) * span;
  for (let i = tl.length - 1; i >= 0; i--) {
    const e = tl[i];
    if (e.conn === c && ms >= e.t0 - span * 0.004 && ms <= (e.t1 ?? Infinity) + span * 0.004) return e;
  }
  return null;
}

// ---------------------------------------------------------------- file map strip
export function drawStrip(canvas, pieces, total, t) {
  const { ctx, w, h } = setup(canvas, 34);
  const pad = 6, bw = w - pad * 2, by = 6, bh = h - 12;
  rr(ctx, pad, by, bw, bh, 6); ctx.fillStyle = C.pend; ctx.fill();
  if (!total) { // no byte offsets (HLS): equal-width slot per piece, in playlist order
    const n = pieces.length;
    if (n < 2) return;
    ctx.save(); rr(ctx, pad, by, bw, bh, 6); ctx.clip();
    for (const p of pieces) {
      if (p.state === PIECE.PENDING || p.state === PIECE.CONNECTING) continue;
      const x = pad + (p.i / n) * bw, fw = bw / n;
      const sz = p.size ?? p.expect;
      const frac = p.state === PIECE.ACTIVE ? (sz ? Math.min(1, p.got / sz) : .5) : 1;
      ctx.fillStyle = p.state === PIECE.DONE ? doneGradient(ctx, 0, by, 0, bh) : p.state === PIECE.ERROR ? C.err : activeColor(p.conn, t);
      ctx.fillRect(x, by, Math.max(1, fw * frac) + .5, bh);
    }
    ctx.restore();
    return;
  }
  ctx.save(); rr(ctx, pad, by, bw, bh, 6); ctx.clip();
  for (const p of pieces) {
    if (p.state === PIECE.PENDING || p.state === PIECE.CONNECTING) continue;
    const x = pad + (p.start / total) * bw;
    const fw = Math.max(1, (p.size / total) * bw);
    const frac = p.state === PIECE.ACTIVE ? p.got / p.size : 1;
    ctx.fillStyle = p.state === PIECE.DONE ? doneGradient(ctx, 0, by, 0, bh) : p.state === PIECE.ERROR ? C.err : activeColor(p.conn, t);
    ctx.fillRect(x, by, Math.max(1, fw * frac) + 0.5, bh);
    if (p.state === PIECE.ACTIVE) { // write head
      ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fillRect(x + fw * frac - 1, by, 2, bh);
    }
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.lineWidth = 1;
  for (let i = 1; i < 4; i++) { const x = Math.round(pad + (bw * i) / 4) + .5; ctx.beginPath(); ctx.moveTo(x, by + bh - 5); ctx.lineTo(x, by + bh); ctx.stroke(); }
}

// ---------------------------------------------------------------- throughput chart
export function drawSpark(canvas, history, fmt) {
  const { ctx, w, h } = setup(canvas, 120);
  const L = 62, T = 10, B = 18, R = 10;
  const cw = w - L - R, ch = h - T - B;
  ctx.font = FONT; ctx.textBaseline = 'middle';
  if (history.length < 2) { ctx.fillStyle = C.text; ctx.fillText('waiting for data…', L + 10, T + ch / 2); return; }
  const peak = Math.max(...history, 1);
  const nice = niceMax(peak);
  ctx.strokeStyle = C.grid; ctx.fillStyle = C.text; ctx.lineWidth = 1;
  for (let i = 0; i <= 3; i++) {
    const y = Math.round(T + (ch * i) / 3) + .5;
    ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(w - R, y); ctx.stroke();
    ctx.textAlign = 'right'; ctx.fillText(fmt(nice * (1 - i / 3)) + '/s', L - 8, y);
  }
  ctx.textAlign = 'left';
  if (history.length < 2) { ctx.fillText('waiting for data…', L + 10, T + ch / 2); return; }
  const pts = history.map((v, i) => [L + (i / (history.length - 1)) * cw, T + ch - (v / nice) * ch]);
  const path = () => {
    ctx.beginPath(); ctx.moveTo(...pts[0]);
    for (let i = 1; i < pts.length; i++) { const mx = (pts[i - 1][0] + pts[i][0]) / 2; ctx.bezierCurveTo(mx, pts[i - 1][1], mx, pts[i][1], ...pts[i]); }
  };
  path(); ctx.lineTo(L + cw, T + ch); ctx.lineTo(L, T + ch); ctx.closePath();
  const g = ctx.createLinearGradient(0, T, 0, T + ch);
  g.addColorStop(0, 'rgba(91,140,255,.45)'); g.addColorStop(1, 'rgba(91,140,255,0)');
  ctx.fillStyle = g; ctx.fill();
  path(); ctx.strokeStyle = '#7ba2ff'; ctx.lineWidth = 2; ctx.stroke();
  const [lx, ly] = pts[pts.length - 1];
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(lx, ly, 3.5, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = C.text; ctx.textAlign = 'left'; ctx.fillText(`last ${Math.round(history.length / 2)}s`, L, h - 6);
}

function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return ([1, 1.2, 1.5, 2, 3, 4, 5, 7.5, 10].find((k) => m <= k * 1.0001) ?? 10) * p;
}
