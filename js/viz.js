import { PIECE } from './downloader.js';

const COLORS = { pend: '#1b2233', line: '#232b3d', done: '#2ecc8f', err: '#ff5d6c' };
const hue = (conn) => (210 + conn * 47) % 360;

function setup(canvas, cssHeight) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  if (cssHeight) canvas.style.height = cssHeight + 'px';
  const h = cssHeight ?? canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

/** Square-ish grid, one cell per piece. Active cells fill left-to-right in their connection's hue. */
export function drawGrid(canvas, pieces, t) {
  const n = pieces.length;
  const W = canvas.clientWidth;
  const gap = n > 1500 ? 0.5 : n > 400 ? 1 : 2;
  // Largest cell size such that n cells fit in width W within a max height of 420px.
  let cell = Math.min(36, Math.max(3, Math.floor(Math.sqrt((W * Math.min(420, W)) / n))));
  let cols = Math.max(1, Math.floor(W / cell));
  while (cell > 3 && Math.ceil(n / cols) * cell > 420) { cell--; cols = Math.max(1, Math.floor(W / cell)); }
  const rows = Math.ceil(n / cols);
  const { ctx } = setup(canvas, Math.max(cell, rows * cell));
  const size = cell - gap;
  const rad = size > 8 ? 3 : 0;
  const pulse = 0.75 + 0.25 * Math.sin(t / 180);

  for (const p of pieces) {
    const x = (p.i % cols) * cell, y = Math.floor(p.i / cols) * cell;
    ctx.fillStyle = COLORS.pend;
    roundRect(ctx, x, y, size, size, rad); ctx.fill();
    let frac = 0, color = null;
    if (p.state === PIECE.DONE) { frac = 1; color = COLORS.done; }
    else if (p.state === PIECE.ACTIVE) {
      frac = p.size ? p.got / p.size : 0.5;
      color = `hsl(${hue(p.conn)} 90% ${55 * pulse + 15}%)`;
    } else if (p.state === PIECE.ERROR) { frac = 1; color = COLORS.err; }
    if (color && frac > 0) {
      ctx.fillStyle = color;
      ctx.save(); roundRect(ctx, x, y, size, size, rad); ctx.clip();
      ctx.fillRect(x, y, size * frac, size);
      ctx.restore();
    }
  }
}

/** One-dimensional map of the file: left edge is byte 0, right edge is the last byte. */
export function drawStrip(canvas, pieces, total, t) {
  const { ctx, w, h } = setup(canvas, 22);
  if (!total) return;
  ctx.fillStyle = COLORS.pend; ctx.fillRect(0, 0, w, h);
  const pulse = 0.75 + 0.25 * Math.sin(t / 180);
  for (const p of pieces) {
    if (p.state === PIECE.PENDING) continue;
    const x = (p.start / total) * w;
    const fw = Math.max(1, (p.size / total) * w);
    const frac = p.state === PIECE.ACTIVE ? p.got / p.size : 1;
    ctx.fillStyle = p.state === PIECE.DONE ? COLORS.done
      : p.state === PIECE.ERROR ? COLORS.err : `hsl(${hue(p.conn)} 90% ${55 * pulse + 15}%)`;
    ctx.fillRect(x, 0, Math.max(1, fw * frac), h);
  }
}

export function drawSpark(canvas, history) {
  const { ctx, w, h } = setup(canvas, 48);
  if (history.length < 2) return;
  const max = Math.max(...history, 1);
  ctx.beginPath();
  history.forEach((v, i) => {
    const x = (i / (history.length - 1)) * w, y = h - 3 - (v / max) * (h - 8);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.strokeStyle = '#5b8cff'; ctx.lineWidth = 2; ctx.stroke();
  ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(91,140,255,.35)'); g.addColorStop(1, 'rgba(91,140,255,0)');
  ctx.fillStyle = g; ctx.fill();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (r) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
}
