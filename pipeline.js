// pipeline.js — Deribit chain -> per-expiry quotes -> SVI fits -> surface grid.
// No DOM here: this module is imported by app.js and also runs under node,
// which is how the numbers in README.md are produced.

import {
  impliedVol, fitSVI, sviW, minButterflyG, surfaceAt, ncdf
} from './volmath.js';

export const API = 'https://www.deribit.com/api/v2/public/';
export const FIT_BAND = 0.55;   // fit inside |ln(K/F)| <= 0.55
export const SURFACE_K = 0.42;  // surface spans +/-SURFACE_K in log-moneyness

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const DAY = 86400000;

export async function fetchJSON(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message || 'api error');
  return body.result;
}

// BTC-25DEC26-44000-C -> 2026-12-25T08:00:00Z. Deribit options expire 08:00 UTC.
// Day-of-month is not zero padded on the first nine days (1JAN27, 8JAN27).
export function expiryFromName(name) {
  const m = name.split('-')[1].match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
  if (!m) return null;
  return Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8, 0, 0);
}

export function reduceChain(spot, book, nowMs) {
  const byExp = new Map();
  for (const r of book) {
    const parts = r.instrument_name.split('-');
    if (parts.length !== 4) continue;
    if (!byExp.has(parts[1])) byExp.set(parts[1], []);
    byExp.get(parts[1]).push(r);
  }

  const slices = [];
  for (const [exp, rows] of byExp) {
    const expiryMs = expiryFromName(rows[0].instrument_name);
    if (!expiryMs) continue;
    const T = (expiryMs - nowMs) / (365 * DAY);
    if (!(T > 1 / 365)) continue;                 // an expiry inside a day has no usable vol
    const F = rows[0].underlying_price;
    if (!(F > 0)) continue;

    // forward from put-call parity, median over the five strikes closest to the money
    const byStrike = new Map();
    for (const r of rows) {
      const p = r.instrument_name.split('-');
      const K = Number(p[2]);
      if (!byStrike.has(K)) byStrike.set(K, {});
      byStrike.get(K)[p[3]] = r;
    }
    const par = [];
    for (const [K, d] of byStrike) {
      if (d.C && d.P && d.C.mark_price > 0 && d.P.mark_price > 0) {
        par.push([Math.abs(Math.log(K / F)), K + (d.C.mark_price - d.P.mark_price) * spot]);
      }
    }
    par.sort((a, b) => a[0] - b[0]);
    const near = par.slice(0, 5).map(v => v[1]).sort((a, b) => a - b);
    const Fpar = near.length ? near[Math.floor(near.length / 2)] : F;

    const points = [];
    for (const r of rows) {
      const p = r.instrument_name.split('-');
      const K = Number(p[2]);
      const isCall = p[3] === 'C';
      if (!(r.mark_price > 0)) continue;
      if (isCall && K < F * 0.97) continue;        // out-of-the-money only
      if (!isCall && K > F * 1.03) continue;
      const k = Math.log(K / F);
      if (Math.abs(k) > 0.85) continue;
      let mid = r.mark_price;
      if (r.bid_price > 0 && r.ask_price > r.bid_price) mid = 0.5 * (r.bid_price + r.ask_price);
      const iv = impliedVol(mid * spot, F, K, T, isCall);
      if (!iv || iv <= 0.02 || iv >= 4) continue;
      points.push({
        K, k, iv, type: p[3], oi: r.open_interest || 0,
        mid, bid: r.bid_price || null, ask: r.ask_price || null,
        ivBid: r.bid_price > 0 ? impliedVol(r.bid_price * spot, F, K, T, isCall) : null,
        ivAsk: r.ask_price > 0 ? impliedVol(r.ask_price * spot, F, K, T, isCall) : null,
        markIv: (r.mark_iv || 0) / 100
      });
    }
    if (points.length < 6) continue;
    points.sort((a, b) => a.K - b.K);
    slices.push({ expiry: exp, expiryMs, T, F, Fpar, points });
  }
  slices.sort((a, b) => a.T - b.T);
  return slices;
}

export function analyse(slices, spot) {
  const fitted = [];
  let quoteCount = 0;
  for (const s of slices) {
    const pts = s.points.filter(p => Math.abs(p.k) <= FIT_BAND);
    if (pts.length < 6) continue;
    const fit = fitSVI(pts, s.T);
    if (!fit) continue;
    const kMin = Math.min(...pts.map(p => p.k));
    const kMax = Math.max(...pts.map(p => p.k));
    const g = minButterflyG(fit.p, kMin, kMax);

    // Quoted butterflies. Every out-of-the-money quote is turned into a call
    // price through put-call parity (C = P + F - K), so both wings are tested
    // on one curve. Two tests: mid prices (indicative) and paying the ask for
    // the wings while receiving the bid for the body (executable).
    let midViol = 0, execViol = 0;
    const byStrike = new Map();
    for (const p of pts) {
      const isCall = p.type === 'C';
      const toCall = px => px * spot + (isCall ? 0 : s.F - p.K);
      const entry = { K: p.K, mid: toCall(p.mid), ask: toCall(p.ask || p.mid), bid: toCall(p.bid || p.mid) };
      const prev = byStrike.get(p.K);
      // near the money both a call and a put qualify; keep the out-of-the-money one
      if (!prev || (isCall && p.K >= s.F) || (!isCall && p.K < s.F)) byStrike.set(p.K, entry);
    }
    const curve = [...byStrike.values()].sort((a, b) => a.K - b.K);
    for (let i = 1; i < curve.length - 1; i++) {
      const a = curve[i - 1], b = curve[i], c = curve[i + 1];
      if (!(c.K > a.K)) continue;
      const w1 = (c.K - b.K) / (c.K - a.K), w3 = (b.K - a.K) / (c.K - a.K);
      const midV = w1 * a.mid + w3 * c.mid - b.mid;
      const exeV = w1 * a.ask + w3 * c.ask - b.bid;
      const scale = Math.max(b.mid, 1e-9);
      if (midV < -1e-4 * scale) midViol++;
      if (exeV < -1e-4 * scale) execViol++;
    }

    pts.forEach((p, i) => { p.resid = fit.resid[i]; });
    const atm = pts.reduce((a, b) => (Math.abs(b.k) < Math.abs(a.k) ? b : a));
    quoteCount += pts.length;
    fitted.push({
      ...s, pts, p: fit.p, kMin, kMax,
      rmse: fit.rmse, maxAbs: fit.maxAbs, resid: fit.resid, wFloor: fit.wFloor,
      gMin: g.gMin, gAt: g.kAt, midViol, execViol, atmIV: atm.iv, atmK: atm.K
    });
  }

  // calendar: fitted total variance must not fall with maturity where both
  // slices have quotes
  const cal = [];
  for (let i = 0; i < fitted.length - 1; i++) {
    const a = fitted[i], b = fitted[i + 1];
    const lo = Math.max(a.kMin, b.kMin), hi = Math.min(a.kMax, b.kMax);
    if (hi <= lo) { cal.push({ from: a.expiry, to: b.expiry, k: null, drop: 0, noOverlap: true }); continue; }
    let worst = 0, kAt = lo;
    for (let j = 0; j <= 60; j++) {
      const k = lo + (hi - lo) * j / 60;
      const d = sviW(a.p, k) - sviW(b.p, k);
      if (d > worst) { worst = d; kAt = k; }
    }
    if (worst > 1e-6) cal.push({ from: a.expiry, to: b.expiry, k: kAt, drop: worst, rel: worst / sviW(b.p, kAt) });
  }

  const atmW = fitted.map(s => ({ T: s.T, w: sviW(s.p, 0) }));
  const atmAt = T => {
    if (!atmW.length) return null;
    if (T <= atmW[0].T) return Math.sqrt(atmW[0].w / atmW[0].T);
    const last = atmW[atmW.length - 1];
    if (T >= last.T) return Math.sqrt(last.w / last.T);
    for (let i = 0; i < atmW.length - 1; i++) {
      if (T >= atmW[i].T && T <= atmW[i + 1].T) {
        const f = (T - atmW[i].T) / (atmW[i + 1].T - atmW[i].T);
        const w = atmW[i].w + f * (atmW[i + 1].w - atmW[i].w);
        return Math.sqrt(w / T);
      }
    }
    return null;
  };

  const rm = fitted.map(s => s.rmse).sort((a, b) => a - b);
  return {
    slices: fitted,
    quoteCount,
    medianRmse: rm.length ? rm[Math.floor(rm.length / 2)] : null,
    maxRmse: rm.length ? rm[rm.length - 1] : null,
    midViol: fitted.reduce((a, s) => a + s.midViol, 0),
    execViol: fitted.reduce((a, s) => a + s.execViol, 0),
    cal,
    atm30: atmAt(30 / 365),
    atmAt
  };
}

export async function loadLive(asset) {
  const idxName = asset === 'BTC' ? 'btc_usd' : 'eth_usd';
  const [idx, book] = await Promise.all([
    fetchJSON(API + 'get_index_price?index_name=' + idxName),
    fetchJSON(API + 'get_book_summary_by_currency?currency=' + asset + '&kind=option')
  ]);
  const nowMs = Date.now();
  const res = analyse(reduceChain(idx.index_price, book, nowMs), idx.index_price);
  return { spot: idx.index_price, ts: nowMs, source: 'live', ...res };
}

export async function loadSnapshot(asset) {
  const res = await fetch('snapshot.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('snapshot unavailable');
  const snap = await res.json();
  const a = snap[asset];
  if (!a) throw new Error('snapshot has no ' + asset);
  const out = analyse(a.slices, a.spot);
  return { spot: a.spot, ts: a.ts, source: 'snapshot', ...out };
}

// Rendered surface grid. Total variance is interpolated across tenor at fixed
// log-moneyness and then forced non-decreasing in tenor, so the picture can
// never show a calendar crossing even where extrapolated wings disagree.
export function buildSurface(data) {
  const slices = data.slices;
  if (!slices.length) return null;
  const NX = 37, NY = 22;
  const ZMAX = 1.5;                      // surface spans -1.75 .. +1.75 standard deviations
  const KREF = 0.85;
  const T0 = slices[0].T, T1 = slices[slices.length - 1].T;

  // total variance on a rectangular log-moneyness grid, forced non-decreasing
  // in tenor so the rendered surface can never show a calendar crossing
  const NK = 97;
  const rect = [];
  for (let j = 0; j < NY; j++) {
    const T = T0 * Math.pow(T1 / T0, j / (NY - 1));
    const row = [];
    for (let i = 0; i < NK; i++) {
      const k = -KREF + 2 * KREF * i / (NK - 1);
      let w = Math.max(0, Math.pow(surfaceAt(slices, k, T), 2) * T);
      if (j > 0 && w < rect[j - 1][i].w) w = rect[j - 1][i].w;
      row.push({ k, T, w });
    }
    rect.push(row);
  }

  const sampleW = (j, k) => {
    const pos = Math.max(0, Math.min(NK - 1, (k + KREF) / (2 * KREF) * (NK - 1)));
    const i0 = Math.min(NK - 2, Math.floor(pos));
    const t = pos - i0;
    return rect[j][i0].w * (1 - t) + rect[j][i0 + 1].w * t;
  };

  // x axis is standardised moneyness: k / (sigma_atm * sqrt(T)). The smile is
  // close to tenor-invariant in those units, which is why a desk reads it that way.
  const grid = [];
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j < NY; j++) {
    const T = rect[j][0].T;
    const wAtm = sampleW(j, 0);
    const sig = Math.sqrt(Math.max(wAtm, 1e-12) / T);
    const row = [];
    for (let i = 0; i < NX; i++) {
      const z = -ZMAX + 2 * ZMAX * i / (NX - 1);
      const k = z * sig * Math.sqrt(T);
      const w = sampleW(j, k);
      const iv = Math.sqrt(Math.max(w, 0) / T);
      row.push({ z, k, T, iv });
      if (iv < lo) lo = iv;
      if (iv > hi) hi = iv;
    }
    grid.push(row);
  }
  return { grid, NX, NY, T0, T1, lo, hi, ZMAX };
}
