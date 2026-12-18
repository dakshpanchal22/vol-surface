// app.js — the interface: surface, smile, term structure, arbitrage table,
// pricer. All of the maths and data handling lives in volmath.js and
// pipeline.js; this file only draws and wires.

import { black76Greeks, sviIV, sviW } from './volmath.js';
import { loadLive, loadSnapshot, buildSurface, SURFACE_K } from './pipeline.js';

const DAY = 86400000;

const state = {
  asset: 'BTC',
  assets: {},
  view: { yaw: -0.55, pitch: 0.72, zoom: 1 },
  mesh: true,
  sel: null,
  smileExpiry: null,
  hover: null
};

const $ = id => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---------- formatting ----------

const nf = (v, d = 0) => v === null || v === undefined || !isFinite(v)
  ? '—'
  : v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v, d = 1) => v === null || v === undefined || !isFinite(v) ? '—' : (v * 100).toFixed(d) + '%';
const volPts = (v, d = 2) => v === null || !isFinite(v) ? '—' : (v * 100).toFixed(d);

function fmtStamp(ms) {
  const d = new Date(ms);
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) + ' UTC';
}

// ---------- canvas helpers ----------

function setupCanvas(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

const RAMP = [
  [0.00, [18, 46, 70]],
  [0.28, [26, 92, 116]],
  [0.52, [42, 150, 148]],
  [0.74, [126, 206, 176]],
  [1.00, [232, 184, 102]]
];

function ramp(t) {
  t = clamp(t, 0, 1);
  for (let i = 1; i < RAMP.length; i++) {
    if (t <= RAMP[i][0]) {
      const [t0, c0] = RAMP[i - 1], [t1, c1] = RAMP[i];
      const f = (t - t0) / (t1 - t0);
      return [0, 1, 2].map(j => Math.round(c0[j] + f * (c1[j] - c0[j])));
    }
  }
  return RAMP[RAMP.length - 1][1];
}

// ---------- surface ----------

const surface = {
  data: null,
  nodes: [],
  drag: null,
  canvas: null,

  // Camera: rotate the box, then fit the projected bounding box into the
  // canvas with room for the axis labels. Fitting the box (rather than a fixed
  // scale) keeps the surface the same size at 390 and at 1440.
  makeProjector(view, w, h, ext) {
    const raw = (X, Y, Z) => {
      const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw);
      const x1 = X * cy - Y * sy;
      const y1 = X * sy + Y * cy;
      const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
      const y2 = y1 * cp - Z * sp;
      const z2 = y1 * sp + Z * cp;
      const depth = y2 + 3.1 / view.zoom;
      const k = 1.9 / depth;
      return { x: x1 * k, y: -z2 * k, d: depth };
    };
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const X of [-ext.x, ext.x]) {
      for (const Y of [-ext.y, ext.y]) {
        for (const Z of [-ext.z, ext.z]) {
          const p = raw(X, Y, Z);
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
      }
    }
    const narrow = w < 520;
    const padL = narrow ? 8 : 46, padR = narrow ? 8 : 34, padT = narrow ? 6 : 14, padB = narrow ? 22 : 30;
    const s = Math.min((w - padL - padR) / (maxX - minX), (h - padT - padB) / (maxY - minY));
    const cx = padL + (w - padL - padR) / 2 - ((minX + maxX) / 2) * s;
    const cy = padT + (h - padT - padB) / 2 - ((minY + maxY) / 2) * s;
    return (X, Y, Z) => {
      const p = raw(X, Y, Z);
      return { x: cx + p.x * s, y: cy + p.y * s, d: p.d };
    };
  },

  draw() {
    const canvas = this.canvas || $('surface');
    this.canvas = canvas;
    const { ctx, w, h } = setupCanvas(canvas);
    ctx.clearRect(0, 0, w, h);
    if (!this.data) return;
    const { grid, NX, NY, ZMAX } = this.data;
    const view = state.view;
    const xn = n => (n.z + ZMAX) / (2 * ZMAX);

    const flat = [];
    for (const row of grid) for (const n of row) flat.push(n.iv);
    flat.sort((a, b) => a - b);
    const zLo = flat[Math.floor(flat.length * 0.05)];
    const zHi = flat[Math.floor(flat.length * 0.95)];
    const zn = v => clamp((v - zLo) / Math.max(zHi - zLo, 1e-6), 0, 1);

    // a narrow canvas needs a taller box, or the surface fits to the width and
    // leaves most of the panel empty
    const wide = w >= 520;
    const ext = { x: wide ? 1.0 : 0.88, y: (wide ? 1.55 : 1.8) / 2, z: (wide ? 0.72 : 1.1) / 2 };
    const world = (x, y, z) => [(x - 0.5) * ext.x * 2, (y - 0.5) * ext.y * 2, (z - 0.5) * ext.z * 2];
    const proj = this.makeProjector(view, w, h, ext);
    const P = (x, y, z) => { const v = world(x, y, z); return proj(v[0], v[1], v[2]); };

    // floor
    const floorZ = -0.08;
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(140,150,165,0.12)';
    for (let i = 0; i <= 4; i++) {
      const a = P(i / 4, 0, floorZ), b = P(i / 4, 1, floorZ);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
    for (let j = 0; j <= 4; j++) {
      const a = P(0, j / 4, floorZ), b = P(1, j / 4, floorZ);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    // quads
    const pos = [];
    for (let j = 0; j < NY; j++) {
      pos.push([]);
      for (let i = 0; i < NX; i++) pos[j].push(world(xn(grid[j][i]), j / (NY - 1), zn(grid[j][i].iv)));
    }
    const quads = [];
    for (let j = 0; j < NY - 1; j++) {
      for (let i = 0; i < NX - 1; i++) {
        const a = pos[j][i], b = pos[j][i + 1], c = pos[j + 1][i + 1], d = pos[j + 1][i];
        const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const v = [d[0] - a[0], d[1] - a[1], d[2] - a[2]];
        let nx = u[1] * v[2] - u[2] * v[1];
        let ny = u[2] * v[0] - u[0] * v[2];
        let nz = u[0] * v[1] - u[1] * v[0];
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        if (nz < 0) { nx = -nx; ny = -ny; nz = -nz; }
        const lambert = clamp(nx * -0.40 + ny * -0.28 + nz * 0.88, 0, 1);
        const pa = P(xn(grid[j][i]), j / (NY - 1), zn(grid[j][i].iv));
        const pb = P(xn(grid[j][i + 1]), j / (NY - 1), zn(grid[j][i + 1].iv));
        const pc = P(xn(grid[j + 1][i + 1]), (j + 1) / (NY - 1), zn(grid[j + 1][i + 1].iv));
        const pd = P(xn(grid[j + 1][i]), (j + 1) / (NY - 1), zn(grid[j + 1][i].iv));
        const zAvg = (grid[j][i].iv + grid[j][i + 1].iv + grid[j + 1][i].iv + grid[j + 1][i + 1].iv) / 4;
        quads.push({ pa, pb, pc, pd, depth: (pa.d + pb.d + pc.d + pd.d) / 4, z: zAvg, lambert });
      }
    }
    quads.sort((a, b) => b.depth - a.depth);
    for (const q of quads) {
      const c = ramp(zn(q.z));
      const k = 0.52 + 0.60 * q.lambert;
      ctx.fillStyle = `rgb(${Math.min(255, c[0] * k) | 0},${Math.min(255, c[1] * k) | 0},${Math.min(255, c[2] * k) | 0})`;
      ctx.beginPath();
      ctx.moveTo(q.pa.x, q.pa.y);
      ctx.lineTo(q.pb.x, q.pb.y);
      ctx.lineTo(q.pc.x, q.pc.y);
      ctx.lineTo(q.pd.x, q.pd.y);
      ctx.closePath();
      ctx.fill();
      if (state.mesh) {
        ctx.strokeStyle = 'rgba(6,10,14,0.16)';
        ctx.lineWidth = 0.5;
        ctx.stroke();
      }
    }

    // quoted edges
    for (const side of [0, NX - 1]) {
      ctx.beginPath();
      for (let j = 0; j < NY; j++) {
        const p = P(xn(grid[j][side]), j / (NY - 1), zn(grid[j][side].iv));
        if (j === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      }
      ctx.strokeStyle = 'rgba(94,234,212,0.35)';
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }

    // labels
    ctx.font = `${w < 520 ? 11 : 10}px ui-monospace, monospace`;
    ctx.fillStyle = 'rgba(140,150,165,0.85)';
    ctx.textAlign = 'center';
    const zTicks = w < 520 ? [-1.5, 0, 1.5] : [-1.5, -1, -0.5, 0, 0.5, 1, 1.5];
    for (const z of zTicks) {
      const p = P((z + ZMAX) / (2 * ZMAX), -0.05, floorZ);
      ctx.fillText(`${z > 0 ? '+' : ''}${z}`, p.x, p.y + 13);
    }
    ctx.textAlign = 'left';
    const tStep = w < 520 ? 3 : 1;
    for (let j = 0; j <= 3; j += tStep) {
      const y = j / 3;
      const T = this.data.T0 * Math.pow(this.data.T1 / this.data.T0, y);
      const p = P(1.03, y, floorZ);
      ctx.fillText(`${(T * 365).toFixed(0)}d`, p.x + 2, p.y + 3);
    }
    ctx.textAlign = 'right';
    const aTop = P(-0.15, 0.02, 1), aBot = P(-0.15, 0.02, 0);
    ctx.strokeStyle = 'rgba(140,150,165,0.18)';
    ctx.beginPath(); ctx.moveTo(aTop.x, aTop.y); ctx.lineTo(aBot.x, aBot.y); ctx.stroke();
    for (let i = 0; i <= 2; i++) {
      const z = i / 2;
      const p = P(-0.15, 0.02, z);
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x + 4, p.y); ctx.stroke();
      ctx.fillText(`${((zLo + (zHi - zLo) * z) * 100).toFixed(0)}%`, p.x - 4, p.y + 3);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(92,101,114,0.9)';
    ctx.fillText(w < 520 ? 'k / (sigma sqrt T)' : 'standardised moneyness  k / (sigma sqrt T)', 10, h - 8);
    ctx.save();
    ctx.translate(w - 9, h * 0.36);
    ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center';
    ctx.fillText('tenor', 0, 0);
    ctx.restore();

    // nodes + marker
    this.nodes = [];
    for (let j = 0; j < NY; j++) {
      for (let i = 0; i < NX; i++) {
        const n = grid[j][i];
        const p = P(xn(n), j / (NY - 1), zn(n.iv));
        this.nodes.push({ ...p, i, j, k: n.k, T: n.T, iv: n.iv, z: n.z });
      }
    }
    const mark = state.hover || state.sel;
    if (mark) {
      const p = P(xn(grid[mark.j][mark.i]), mark.j / (NY - 1), zn(mark.iv));
      ctx.beginPath();
      ctx.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#0a0c0f';
      ctx.fill();
      ctx.strokeStyle = '#5eead4';
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }
  },

  hitTest(px, py) {
    for (const n of this.nodes) {
      const d = (n.x - px) ** 2 + (n.y - py) ** 2;
      if (d < bestD) { bestD = d; best = n; }
    }
    return best;
  }
};
// ---------- smile ----------

function drawSmile() {
  const { ctx, w, h } = setupCanvas($('smile'));
  ctx.clearRect(0, 0, w, h);
  const data = state.assets[state.asset];
  if (!data) return;
  const slice = data.slices.find(s => s.expiry === state.smileExpiry) || data.slices[0];
  if (!slice) return;
  const padL = 44, padR = 16, padT = 14, padB = 46;
  const resH = 26;
  const plotH = h - padT - padB - resH;
  const plotW = w - padL - padR;

  const pts = slice.pts;
  const kMin = Math.min(slice.kMin, -0.05), kMax = Math.max(slice.kMax, 0.05);
  const curve = [];
  for (let i = 0; i <= 120; i++) {
    const k = kMin + (kMax - kMin) * i / 120;
    curve.push({ k, iv: sviIV(slice.p, k, slice.T) });
  }
  const ivs = pts.map(p => p.iv).concat(curve.map(c => c.iv)).filter(v => v > 0 && v < 4);
  let lo = Math.min(...ivs), hi = Math.max(...ivs);
  const pad = (hi - lo) * 0.12 + 0.005;
  lo -= pad; hi += pad;

  const X = k => padL + (k - kMin) / (kMax - kMin) * plotW;
  const Y = v => padT + (1 - (v - lo) / (hi - lo)) * plotH;

  ctx.strokeStyle = 'rgba(140,150,165,0.10)';
  ctx.lineWidth = 1;
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(140,150,165,0.75)';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const v = lo + (hi - lo) * i / 4;
    const y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(`${(v * 100).toFixed(0)}%`, padL - 8, y + 3);
  }
  ctx.textAlign = 'center';
  for (let i = 0; i <= 4; i++) {
    const k = kMin + (kMax - kMin) * i / 4;
    const mv = (Math.exp(k) - 1) * 100;
    ctx.fillText(`${mv > 0 ? '+' : ''}${mv.toFixed(0)}%`, X(k), h - padB + 14);
  }

  ctx.strokeStyle = 'rgba(94,234,212,0.35)';
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(X(0), padT); ctx.lineTo(X(0), padT + plotH); ctx.stroke();
  ctx.setLineDash([]);

  for (const p of pts) {
    if (p.ivBid == null || p.ivAsk == null) continue;
    if (p.ivAsk < lo || p.ivBid > hi) continue;
    ctx.strokeStyle = 'rgba(140,150,165,0.45)';
    ctx.beginPath();
    ctx.moveTo(X(p.k), Y(p.ivBid));
    ctx.lineTo(X(p.k), Y(p.ivAsk));
    ctx.stroke();
  }

  ctx.strokeStyle = '#5eead4';
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  curve.forEach((c, i) => {
    const x = X(c.k), y = Y(c.iv);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(X(p.k), Y(p.iv), 2.6, 0, Math.PI * 2);
    ctx.fillStyle = p.type === 'C' ? 'rgba(232,184,102,0.95)' : 'rgba(126,206,176,0.95)';
    ctx.fill();
  }

  const ry = padT + plotH + 16;
  const maxR = Math.max(0.002, ...pts.map(p => Math.abs(p.resid)));
  ctx.strokeStyle = 'rgba(140,150,165,0.25)';
  ctx.beginPath(); ctx.moveTo(padL, ry); ctx.lineTo(w - padR, ry); ctx.stroke();
  for (const p of pts) {
    const x = X(p.k);
    const hgt = (p.resid / maxR) * (resH * 0.42);
    ctx.strokeStyle = p.resid >= 0 ? 'rgba(94,234,212,0.85)' : 'rgba(232,105,95,0.85)';
    ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(x, ry); ctx.lineTo(x, ry - hgt); ctx.stroke();
  }
  ctx.fillStyle = 'rgba(140,150,165,0.7)';
  ctx.textAlign = 'left';
  ctx.font = '9.5px ui-monospace, monospace';
  ctx.fillText(`residual ±${(maxR * 100).toFixed(2)} vol pts`, padL, h - 6);
  ctx.textAlign = 'right';
  ctx.fillText('calls · puts', w - padR, h - 6);
}

// ---------- term structure ----------

function drawTerm() {
  const { ctx, w, h } = setupCanvas($('term'));
  ctx.clearRect(0, 0, w, h);
  const data = state.assets[state.asset];
  if (!data || !data.slices.length) return;
  const padL = 46, padR = 18, padT = 12, padB = 24;
  const plotW = w - padL - padR, plotH = h - padT - padB;
  const xs = data.slices.map(s => Math.log10(s.T * 365));
  const ys = data.slices.map(s => sviIV(s.p, 0, s.T));
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const yl = Math.min(...ys) - 0.01, yh = Math.max(...ys) + 0.01;
  const X = d => padL + (Math.log10(d) - x0) / (x1 - x0) * plotW;
  const Y = v => padT + (1 - (v - yl) / (yh - yl)) * plotH;

  ctx.strokeStyle = 'rgba(140,150,165,0.10)';
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(140,150,165,0.75)';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 3; i++) {
    const v = yl + (yh - yl) * i / 3;
    const y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(`${(v * 100).toFixed(0)}%`, padL - 8, y + 3);
  }
  ctx.textAlign = 'center';
  for (const d of [7, 30, 90, 180]) {
    if (Math.log10(d) < x0 || Math.log10(d) > x1) continue;
    ctx.fillText(`${d}d`, X(d), h - 8);
  }

  ctx.strokeStyle = 'rgba(94,234,212,0.85)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  data.slices.forEach((s, i) => {
    const x = X(s.T * 365), y = Y(sviIV(s.p, 0, s.T));
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  for (const s of data.slices) {
    ctx.beginPath();
    ctx.arc(X(s.T * 365), Y(sviIV(s.p, 0, s.T)), 2.8, 0, Math.PI * 2);
    ctx.fillStyle = '#5eead4';
    ctx.fill();
  }
  if (data.atm30 != null) {
    ctx.strokeStyle = 'rgba(232,184,102,0.8)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(X(30), padT); ctx.lineTo(X(30), padT + plotH); ctx.stroke();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(X(30), Y(data.atm30), 3.6, 0, Math.PI * 2);
    ctx.fillStyle = '#e8b866';
    ctx.fill();
  }
}

// ---------- panels ----------

function renderKpis() {
  const d = state.assets[state.asset];
  if (!d) return;
  $('kpi-atm').textContent = d.atm30 != null ? pct(d.atm30, 1) : '—';
  $('kpi-atm-s').textContent = `${d.slices.length} expiries · ${d.quoteCount} quotes`;

  $('kpi-fit').textContent = volPts(d.medianRmse, 2);
  $('kpi-fit-s').textContent = d.medianRmse != null
    ? `median RMSE · worst ${volPts(d.maxRmse, 2)} vol pts`
    : 'median RMSE, vol points';
  $('kpi-fit').className = 'kpi-v ' + (d.medianRmse == null ? '' : d.medianRmse < 0.005 ? 'good' : d.medianRmse < 0.01 ? '' : 'warn');

  $('kpi-bfly').textContent = String(d.execViol);
  $('kpi-bfly-s').textContent = d.midViol
    ? `${d.midViol} mid-price, all inside the spread`
    : 'executable violations, all expiries';
  $('kpi-bfly').className = 'kpi-v ' + (d.execViol === 0 ? 'good' : 'bad');

  const crossings = d.cal.filter(c => !c.noOverlap && c.drop > 0).length;
  const noOverlap = d.cal.filter(c => c.noOverlap).length;
  $('kpi-cal').textContent = String(crossings);
  $('kpi-cal-s').textContent = noOverlap
    ? `${crossings} crossings · ${noOverlap} tenor pairs with no shared strikes`
    : 'crossings inside quoted strikes';
  $('kpi-cal').className = 'kpi-v ' + (crossings === 0 ? 'good' : 'warn');
}

function renderArbTable() {
  const d = state.assets[state.asset];
  const body = $('arb-body');
  body.innerHTML = '';
  if (!d) return;
  for (const s of d.slices) {
    const calPair = d.cal.find(c => c.from === s.expiry);
    const calOk = !calPair || calPair.drop === 0 || calPair.noOverlap;
    const bflyOk = s.execViol === 0;
    const tr = document.createElement('tr');
    tr.innerHTML =
      `<td>${s.expiry}</td>` +
      `<td class="n">${(s.T * 365).toFixed(0)}</td>` +
      `<td class="n">${pct(s.atmIV, 1)}</td>` +
      `<td class="n">${volPts(s.rmse, 2)}</td>` +
      `<td class="n">${s.gMin.toFixed(2)}</td>` +
      `<td><span class="pill ${bflyOk ? 'ok' : 'bad'}">${bflyOk ? 'clean' : s.execViol + ' exec'}${
        s.midViol ? ` · ${s.midViol} mid` : ''}</span></td>` +
      `<td><span class="pill ${calPair && calPair.noOverlap ? 'na' : calOk ? 'ok' : 'warn'}">${
        calPair && calPair.noOverlap ? 'n/a' : calOk ? 'clean' : 'crossing'}</span></td>`;
    tr.addEventListener('click', () => selectExpiry(s.expiry));
    body.appendChild(tr);
  }
  const clean = d.slices.filter(s => s.execViol === 0 && s.gMin >= 0).length;
  $('arb-foot').textContent =
    `${clean} of ${d.slices.length} fitted slices pass both tests. ` +
    `g min is Gatheral's butterfly function on the quoted strike range; below zero means the fit implies a negative density.`;
}

function renderSmileChips() {
  const d = state.assets[state.asset];
  const wrap = $('smile-chips');
  wrap.innerHTML = '';
  if (!d) return;
  for (const s of d.slices) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (s.expiry === state.smileExpiry ? ' is-on' : '');
    b.textContent = s.expiry.slice(0, -2);
    b.addEventListener('click', () => selectExpiry(s.expiry));
    wrap.appendChild(b);
  }
}

function selectExpiry(expiry) {
  const d = state.assets[state.asset];
  const s = d && d.slices.find(x => x.expiry === expiry);
  if (!s) return;
  state.smileExpiry = expiry;
  renderSmileChips();
  $('smile-title').textContent = `${expiry} · ${(s.T * 365).toFixed(1)}d · F ${nf(s.F, 0)}`;
  $('smile-foot').textContent =
    `SVI RMSE ${volPts(s.rmse, 2)} vol pts · worst ${volPts(s.maxAbs, 2)} · ${s.pts.length} quotes · ` +
    `F ${nf(s.F, 0)} (parity ${nf(s.Fpar, 0)}) · ` +
    `butterfly ${s.execViol === 0 ? 'clean' : s.execViol + ' executable'}` +
    `${s.midViol ? `, ${s.midViol} mid-price inside the spread` : ''} · g min ${s.gMin.toFixed(2)}`;
  drawSmile();
  syncPricer();
}

function renderSurfaceFoot() {
  const d = state.assets[state.asset];
  if (!d) return;
  const short = window.innerWidth < 760;
  $('surface-foot').textContent = short
    ? `${d.slices.length} expiries · ${d.quoteCount} quotes · ${d.source} ${new Date(d.ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} UTC`
    : `${d.slices.length} expiries · ${d.quoteCount} out-of-the-money quotes · ` +
      `x axis is standardised moneyness, k / (sigma sqrt T) · ${d.source} ${fmtStamp(d.ts)} · ` +
      `heights and colours are the fitted SVI slices`;
}

// ---------- pricer ----------

function syncPricer() {
  const d = state.assets[state.asset];
  if (!d) return;
  const sel = $('p-expiry');
  const cur = sel.value;
  sel.innerHTML = '';
  for (const s of d.slices) {
    const o = document.createElement('option');
    o.value = s.expiry;
    o.textContent = `${s.expiry} · ${(s.T * 365).toFixed(0)}d`;
    sel.appendChild(o);
  }
  sel.value = cur && d.slices.some(s => s.expiry === cur) ? cur : (state.smileExpiry || d.slices[0].expiry);
  const s = d.slices.find(x => x.expiry === sel.value);
  if (s && $('p-strike').dataset.exp !== sel.value) {
    $('p-strike').value = Math.round(s.atmK);
    $('p-strike').dataset.exp = sel.value;
  }
  priceIt();
}

function priceIt() {
  const d = state.assets[state.asset];
  if (!d) return;
  const s = d.slices.find(x => x.expiry === $('p-expiry').value) || d.slices[0];
  const K = Number($('p-strike').value);
  const isCall = $('p-type').value === 'C';
  if (!s || !(K > 0)) return;
  const k = Math.log(K / s.F);
  const iv = sviIV(s.p, k, s.T);
  const g = black76Greeks(s.F, K, s.T, iv, isCall);
  $('p-iv').textContent = pct(iv, 2);
  $('p-price').textContent = nf(g.price, 1);
  $('p-delta').textContent = g.delta.toFixed(3);
  $('p-gamma').textContent = (g.gamma * 10000).toFixed(3) + ' /1%';
  $('p-vega').textContent = nf(g.vega / 100, 1);
  $('p-theta').textContent = nf(g.theta / 365, 1);

  const m = s.pts.find(p => Math.abs(p.K - K) < 1e-6);
  const band = Math.abs(k) > 0.55 ? ' · outside the fitted strike band, extrapolated' : '';
  $('p-note').textContent = m
    ? `market mid ${nf(m.mid * d.spot, 1)} (${nf(m.bid ? m.bid * d.spot : null, 1)} / ${nf(m.ask ? m.ask * d.spot : null, 1)}) · Deribit mark IV ${pct(m.markIv, 1)} · F ${nf(s.F, 0)} · r = 0${band}`
    : `no quote at this strike · F ${nf(s.F, 0)} · r = 0 · forward from put-call parity${band}`;
}

// ---------- render ----------

function renderAll() {
  const d = state.assets[state.asset];
  renderKpis();
  renderArbTable();
  renderSurfaceFoot();
  surface.data = buildSurface(d);
  surface.draw();
  if (!state.smileExpiry || !d.slices.some(s => s.expiry === state.smileExpiry)) {
    const band = d.slices.filter(s => s.T * 365 >= 5 && s.T * 365 <= 90);
    const pool = band.length ? band : d.slices;
    const best = pool.reduce((a, b) => (b.pts.length > a.pts.length ? b : a));
    state.smileExpiry = best ? best.expiry : null;
  }
  renderSmileChips();
  selectExpiry(state.smileExpiry);
  drawTerm();
  $('spot').textContent = nf(d.spot, 2);
  const near30 = d.slices.reduce((a, b) => Math.abs(b.T - 30 / 365) < Math.abs(a.T - 30 / 365) ? b : a);
  $('fwd30').textContent = nf(near30.F, 2);
  $('status').innerHTML = `<i class="dot ${d.source === 'live' ? 'live' : 'stale'}"></i><span>${d.source === 'live' ? 'live' : 'snapshot'}</span>`;
  const crossings = d.cal.filter(c => !c.noOverlap && c.drop > 0).length;
  $('headline').innerHTML =
    `<b>${d.slices.length}</b> expiries calibrated · ` +
    (d.execViol === 0
      ? `<span class="ok">no executable butterfly arbitrage</span>`
      : `<b>${d.execViol}</b> executable butterfly violations`) +
    (d.midViol ? ` (${d.midViol} mid-price, all inside the bid-ask)` : '') +
    ` · ` + (crossings === 0
      ? `<span class="ok">no calendar crossings</span>`
      : `<b>${crossings}</b> calendar crossings`) +
    ` · median fit error <b>${volPts(d.medianRmse, 2)}</b> vol pts · ATM 30d <b>${pct(d.atm30, 1)}</b>`;
  $('foot-stamp').textContent = `Chain pulled ${fmtStamp(d.ts)}${d.source === 'snapshot' ? ' — snapshot, the live feed did not answer' : ''}.`;
  $('surface-loading').hidden = true;
}

async function ensureAsset(asset) {
  if (state.assets[asset]) return state.assets[asset];
  try {
    state.assets[asset] = await loadLive(asset);
  } catch (err) {
    console.warn('live feed failed, using snapshot', err);
    state.assets[asset] = await loadSnapshot(asset);
  }
  return state.assets[asset];
}

function setAsset(asset) {
  state.asset = asset;
  state.smileExpiry = null;
  state.sel = null;
  state.hover = null;
  $('surface-readout').hidden = true;
  document.querySelectorAll('.seg-btn').forEach(b => {
    const on = b.dataset.asset === asset;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $('surface-loading').hidden = false;
  ensureAsset(asset).then(renderAll).catch(err => {
    $('surface-loading').hidden = false;
    $('surface-loading').textContent = 'no data: ' + err.message;
  });
}

// ---------- input ----------

function showReadout(n) {
  const el = $('surface-readout');
  if (!n) { el.hidden = true; return; }
  const d = state.assets[state.asset];
  const slice = d.slices.reduce((a, b) => Math.abs(b.T - n.T) < Math.abs(a.T - n.T) ? b : a);
  el.hidden = false;
  el.innerHTML =
    `<span>tenor</span> ${(n.T * 365).toFixed(1)}d<br>` +
    `<span>moneyness</span> ${((Math.exp(n.k) - 1) * 100).toFixed(1)}%<br>` +
    `<span>strike</span> ${nf(slice.F * Math.exp(n.k), 0)}<br>` +
    `<b>IV ${pct(n.iv, 2)}</b>`;
}

function attachSurfaceInput() {
  const canvas = $('surface');
  let pinch = null;

  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    surface.drag = { x: e.clientX, y: e.clientY, yaw: state.view.yaw, pitch: state.view.pitch, moved: 0 };
  });
  canvas.addEventListener('pointermove', e => {
    const rect = canvas.getBoundingClientRect();
    if (surface.drag) {
      const dx = e.clientX - surface.drag.x;
      const dy = e.clientY - surface.drag.y;
      surface.drag.moved += Math.abs(dx) + Math.abs(dy);
      state.view.yaw = surface.drag.yaw + dx * 0.008;
      state.view.pitch = clamp(surface.drag.pitch + dy * 0.006, 0.04, 1.15);
      surface.draw();
    } else {
      const n = surface.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      state.hover = n;
      showReadout(n);
      surface.draw();
    }
  });
  canvas.addEventListener('pointerup', e => {
    const rect = canvas.getBoundingClientRect();
    const wasDrag = surface.drag && surface.drag.moved > 6;
    surface.drag = null;
    if (!wasDrag) {
      const n = surface.hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (n) {
        state.sel = n;
        showReadout(n);
        surface.draw();
        const near = state.assets[state.asset].slices.reduce((a, b) =>
          Math.abs(b.T - n.T) < Math.abs(a.T - n.T) ? b : a);
        selectExpiry(near.expiry);
      }
    }
  });
  canvas.addEventListener('pointerleave', () => { state.hover = null; surface.draw(); });
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    state.view.zoom = clamp(state.view.zoom * (e.deltaY > 0 ? 0.94 : 1.06), 0.6, 2.4);
    surface.draw();
  }, { passive: false });
  canvas.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      pinch = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    }
  }, { passive: true });
  canvas.addEventListener('touchmove', e => {
    if (e.touches.length === 2 && pinch) {
      const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
      state.view.zoom = clamp(state.view.zoom * (d / pinch), 0.6, 2.4);
      pinch = d;
      surface.draw();
    }
  }, { passive: true });
  canvas.addEventListener('dblclick', resetView);
}

function resetView() {
  state.view = { yaw: -0.55, pitch: window.innerWidth < 520 ? 0.82 : 0.72, zoom: 1 };
  state.sel = null;
  state.hover = null;
  $('surface-readout').hidden = true;
  surface.draw();
}

function boot() {
  // optional shareable view: #yaw=-0.6&pitch=0.5&zoom=1
  if (window.innerWidth < 520) state.view.pitch = 0.82;
  const hp = new URLSearchParams(location.hash.slice(1));
  if (hp.has('yaw')) state.view.yaw = Number(hp.get('yaw'));
  if (hp.has('pitch')) state.view.pitch = Number(hp.get('pitch'));
  if (hp.has('zoom')) state.view.zoom = Number(hp.get('zoom'));
  const startAsset = hp.get('asset') === 'ETH' ? 'ETH' : 'BTC';
  attachSurfaceInput();
  document.querySelectorAll('.seg-btn').forEach(b => b.addEventListener('click', () => setAsset(b.dataset.asset)));
  $('btn-reset').addEventListener('click', resetView);
  $('btn-wire').addEventListener('click', e => {
    state.mesh = !state.mesh;
    e.currentTarget.classList.toggle('is-on', state.mesh);
    e.currentTarget.setAttribute('aria-pressed', state.mesh ? 'true' : 'false');
    surface.draw();
  });
  $('p-expiry').addEventListener('change', () => {
    const d = state.assets[state.asset];
    const s = d && d.slices.find(x => x.expiry === $('p-expiry').value);
    if (s) { $('p-strike').value = Math.round(s.atmK); $('p-strike').dataset.exp = s.expiry; }
    priceIt();
  });
  $('p-strike').addEventListener('input', priceIt);
  $('p-type').addEventListener('change', priceIt);

  const redraw = () => {
    surface.draw();
    if (state.smileExpiry) drawSmile();
    drawTerm();
  };
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(redraw);
    ro.observe($('surface-wrap'));
    ro.observe($('smile').parentElement);
    ro.observe($('term').parentElement);
  }
  window.addEventListener('resize', redraw);

  window.volsurface = { state, surface };
  setAsset(startAsset);
}

boot();
