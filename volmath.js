// volmath.js — option pricing, implied vol, SVI calibration and arbitrage tests.
// Everything here is dependency-free and runs in the browser and in node.
// Conventions: F is the forward for the expiry, T is in years, vol in decimals.

// ---------- normal distribution ----------

// Abramowitz & Stegun 7.1.26 style erf with the Numerical Recipes erfc
// rational approximation; |error| < 1.2e-7, enough for vol to ~1e-5.
export function ncdf(x) {
  return 0.5 * erfc(-x / Math.SQRT2);
}

export function npdf(x) {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const ans = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 +
    t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 +
    t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? ans : 2 - ans;
}

// ---------- Black-76 ----------

export function black76(F, K, T, sigma, isCall) {
  if (T <= 0 || sigma <= 0) return Math.max(0, isCall ? F - K : K - F);
  const sq = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * sq * sq) / sq;
  const d2 = d1 - sq;
  return isCall
    ? F * ncdf(d1) - K * ncdf(d2)
    : K * ncdf(-d2) - F * ncdf(-d1);
}

// Greeks. Delta is with respect to the forward (futures-style delta),
// gamma per unit of F, vega per 1.00 of vol (divide by 100 for one vol point),
// theta per year (divide by 365 for one day).
export function black76Greeks(F, K, T, sigma, isCall) {
  const price = black76(F, K, T, sigma, isCall);
  if (T <= 0 || sigma <= 0) {
    return { price, delta: isCall ? (F > K ? 1 : 0) : (F < K ? -1 : 0), gamma: 0, vega: 0, theta: 0 };
  }
  const sq = sigma * Math.sqrt(T);
  const d1 = (Math.log(F / K) + 0.5 * sq * sq) / sq;
  const d2 = d1 - sq;
  const pdf = npdf(d1);
  const delta = isCall ? ncdf(d1) : -ncdf(-d1);
  const gamma = pdf / (F * sq);
  const vega = F * pdf * Math.sqrt(T);
  const theta = -F * pdf * sigma / (2 * Math.sqrt(T));
  return { price, delta, gamma, vega, theta };
}

// Implied vol by bisection on [lo, hi]; returns null when the price is not
// reachable inside the bracket (below intrinsic, or beyond 500 vol points).
export function impliedVol(price, F, K, T, isCall, lo = 1e-4, hi = 5.0) {
  if (!(price > 0) || !(T > 0) || !(F > 0) || !(K > 0)) return null;
  const intrinsic = Math.max(0, isCall ? F - K : K - F);
  if (price <= intrinsic + 1e-12) return null;
  if (black76(F, K, T, hi, isCall) < price) return null;
  let a = lo, b = hi;
  for (let i = 0; i < 90; i++) {
    const mid = 0.5 * (a + b);
    if (black76(F, K, T, mid, isCall) < price) a = mid; else b = mid;
  }
  return 0.5 * (a + b);
}

// ---------- SVI ----------
// Gatheral's raw parameterisation, in total variance w = sigma^2 * T:
//   w(k) = a + b * ( rho * (k - m) + sqrt( (k - m)^2 + sigma^2 ) )
// k is log-moneyness ln(K/F). p = [a, b, rho, m, sigma].

export function sviW(p, k) {
  const [a, b, rho, m, s] = p;
  const d = k - m;
  return a + b * (rho * d + Math.sqrt(d * d + s * s));
}

export function sviIV(p, k, T) {
  const w = sviW(p, k);
  return w > 0 ? Math.sqrt(w / T) : 0;
}

export function sviSlope(p, k) {
  const [, b, rho, m, s] = p;
  const d = k - m;
  return b * (rho + d / Math.sqrt(d * d + s * s));
}

export function sviCurv(p, k) {
  const [, b, , m, s] = p;
  const d = k - m;
  const q = d * d + s * s;
  return b * s * s / (q * Math.sqrt(q));
}

// Gatheral's butterfly (risk-neutral density) condition on total variance:
//   g(k) = (1 - k w'/(2w))^2 - (w'^2/4)(1/w + 1/4) + w''/2  >=  0
export function butterflyG(p, k) {
  const w = sviW(p, k);
  const w1 = sviSlope(p, k);
  const w2 = sviCurv(p, k);
  return Math.pow(1 - k * w1 / (2 * w), 2) - (w1 * w1 / 4) * (1 / w + 0.25) + w2 / 2;
}

// Unconstrained SVI least squares by Levenberg-Marquardt.
// Reparameterised so b = exp(beta), rho = tanh(r), sigma = exp(s), which keeps
// b > 0, |rho| < 1, sigma > 0 without box constraints. A penalty keeps
// a + b*sigma*sqrt(1-rho^2) >= 0, i.e. total variance non-negative everywhere.
// Bounds that keep the fit interior rather than collapsing into the linear-wing
// limit (b -> inf, sigma -> 0), which reproduces the quotes but produces a
// V-shaped slice with no usable curvature and often a negative density.
const BOUNDS = {
  a: [-0.5, 1.0],
  beta: [Math.log(1e-4), Math.log(2.0)],
  r: [Math.atanh(-0.95), Math.atanh(0.95)],
  m: [-3.0, 3.0],
  s: [Math.log(0.02), Math.log(2.0)]
};

function clampX(x) {
  const out = x.slice();
  const keys = ['a', 'beta', 'r', 'm', 's'];
  for (let i = 0; i < 5; i++) {
    const [lo, hi] = BOUNDS[keys[i]];
    if (out[i] < lo) out[i] = lo;
    if (out[i] > hi) out[i] = hi;
  }
  return out;
}

function unpack(x) {
  return [x[0], Math.exp(x[1]), Math.tanh(x[2]), x[3], Math.exp(x[4])];
}

function pack(p) {
  return [p[0], Math.log(Math.max(p[1], 1e-8)), Math.atanh(Math.max(-0.999, Math.min(0.999, p[2]))), p[3], Math.log(Math.max(p[4], 1e-6))];
}

function sviResiduals(x, ks, ws, weights, penaltyScale) {
  const p = unpack(x);
  const out = new Array(ks.length);
  for (let i = 0; i < ks.length; i++) {
    out[i] = weights[i] * (sviW(p, ks[i]) - ws[i]);
  }
  // non-negative total variance: a + b*sigma*sqrt(1-rho^2) >= 0
  const wMin = p[0] + p[1] * p[4] * Math.sqrt(Math.max(0, 1 - p[2] * p[2]));
  out.push(penaltyScale * Math.max(0, -wMin));
  return out;
}

function sumSq(a) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return s;
}

function solve5(A, b) {
  // Gaussian elimination with partial pivoting on a 5x5 system.
  const n = 5;
  const M = A.map((row, i) => row.concat([b[i]]));
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    const tmp = M[c]; M[c] = M[piv]; M[piv] = tmp;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n);
  for (let i = 0; i < n; i++) x[i] = M[i][n] / M[i][i];
  return x;
}

// pts: [{k, iv, weight?}]. Returns {p, rmse, maxAbs, resid:[]} or null.
export function fitSVI(pts, T, opts = {}) {
  const ks = pts.map(d => d.k);
  const ivs = pts.map(d => d.iv);
  const ws = ivs.map(v => v * v * T);
  const weights = pts.map(d => (d.weight === undefined ? 1 : d.weight));
  const penaltyScale = 1e3;
  const kMin = Math.min(...ks), kMax = Math.max(...ks);
  const wMin = Math.min(...ws), wMax = Math.max(...ws);
  const kAtMin = ks[ws.indexOf(wMin)];
  const span = Math.max(kMax - kMin, 0.05);

  const starts = [];
  for (const rho0 of [-0.75, -0.45, -0.15, 0.15, 0.45, 0.75]) {
    const p0 = [
      Math.max(wMin * 0.85, 1e-5),
      Math.max((wMax - wMin) / (2 * span), 1e-4),
      rho0,
      kAtMin,
      0.1 * span + 1e-3
    ];
    starts.push(pack(p0));
  }
  if (opts.p0) starts.unshift(pack(opts.p0));

  let best = null;
  for (const x0 of starts) {
    let x = clampX(x0);
    let r = sviResiduals(x, ks, ws, weights, penaltyScale);
    let cost = sumSq(r);
    let lambda = 1e-2;
    for (let iter = 0; iter < 220; iter++) {
      // numerical Jacobian
      const n = 5, m = r.length;
      const J = [];
      for (let j = 0; j < n; j++) {
        const h = 1e-6 * Math.max(1, Math.abs(x[j]));
        const xp = x.slice(); xp[j] += h;
        const rp = sviResiduals(xp, ks, ws, weights, penaltyScale);
        const col = new Array(m);
        for (let i = 0; i < m; i++) col[i] = (rp[i] - r[i]) / h;
        J.push(col);
      }
      // normal equations
      const A = [], g = [];
      for (let a = 0; a < n; a++) {
        const row = new Array(n).fill(0);
        for (let b2 = 0; b2 < n; b2++) {
          let s = 0;
          for (let i = 0; i < m; i++) s += J[a][i] * J[b2][i];
          row[b2] = s;
        }
        A.push(row);
        let s = 0;
        for (let i = 0; i < m; i++) s += J[a][i] * r[i];
        g.push(s);
      }
      let improved = false;
      for (let tries = 0; tries < 12; tries++) {
        const Ad = A.map((row, i) => row.map((v, j) => (i === j ? v * (1 + lambda) + 1e-12 : v)));
        const rhs = g.map(v => -v);
        const delta = solve5(Ad, rhs);
        if (!delta) { lambda *= 10; continue; }
        const xn = clampX(x.map((v, i) => v + delta[i]));
        const rn = sviResiduals(xn, ks, ws, weights, penaltyScale);
        const cn = sumSq(rn);
        if (cn < cost) {
          x = xn; r = rn; cost = cn;
          lambda = Math.max(lambda / 3, 1e-10);
          improved = true;
          break;
        }
        lambda *= 8;
      }
      if (!improved) break;
      if (Math.abs(cost) < 1e-18) break;
    }
    if (!best || cost < best.cost) best = { x, cost };
  }
  if (!best) return null;
  const p = unpack(best.x);
  const resid = pts.map(d => sviIV(p, d.k, T) - d.iv);
  const rmse = Math.sqrt(resid.reduce((s, v) => s + v * v, 0) / resid.length);
  const maxAbs = resid.reduce((s, v) => Math.max(s, Math.abs(v)), 0);
  const wFloor = p[0] + p[1] * p[4] * Math.sqrt(Math.max(0, 1 - p[2] * p[2]));
  return { p, rmse, maxAbs, resid, wFloor };
}

// Smallest g(k) over a range; negative means the fitted slice admits
// butterfly arbitrage (a negative risk-neutral density).
export function minButterflyG(p, kMin, kMax, n = 240) {
  let gMin = Infinity, kAt = kMin;
  for (let i = 0; i <= n; i++) {
    const k = kMin + (kMax - kMin) * i / n;
    const g = butterflyG(p, k);
    if (g < gMin) { gMin = g; kAt = k; }
  }
  return { gMin, kAt };
}

// Convexity of the quoted call curve in strike, in price space.
// For three strikes K1<K2<K3 the interpolated butterfly value
//   w1*C(K1) + w3*C(K3) - C(K2),  w1=(K3-K2)/(K3-K1), w3=(K2-K1)/(K3-K1)
// must be >= 0. Returns the list of negative values (violations).
export function quoteButterfly(calls, tol = 1e-9) {
  const out = [];
  for (let i = 1; i < calls.length - 1; i++) {
    const [k1, c1] = calls[i - 1], [k2, c2] = calls[i], [k3, c3] = calls[i + 1];
    if (!(k3 > k1)) continue;
    const w1 = (k3 - k2) / (k3 - k1), w3 = (k2 - k1) / (k3 - k1);
    const v = c1 * w1 + c3 * w3 - c2;
    const scale = Math.max(Math.abs(c2), Math.abs(c1), Math.abs(c3), tol);
    if (v < -1e-6 * scale) out.push({ k: k2, value: v, scale });
  }
  return out;
}

// Calendar: fitted total variance at fixed log-moneyness must not decrease
// with maturity. Compares each adjacent pair over a common k grid.
export function calendarViolations(slices, kMin = -1.0, kMax = 0.5, n = 40, tol = 1e-6) {
  const out = [];
  for (let i = 0; i < slices.length - 1; i++) {
    const a = slices[i], b = slices[i + 1];
    let worst = 0, kAt = 0;
    for (let j = 0; j <= n; j++) {
      const k = kMin + (kMax - kMin) * j / n;
      const wa = sviW(a.p, k), wb = sviW(b.p, k);
      const d = wa - wb;
      if (d > worst) { worst = d; kAt = k; }
    }
    if (worst > tol) out.push({ from: a.expiry, to: b.expiry, k: kAt, drop: worst, rel: worst / sviW(b.p, kAt) });
  }
  return out;
}

// Total variance interpolated across tenor at fixed k (linear in T).
// Used to build the 3D surface between quoted expiries.
export function surfaceAt(slices, k, T) {
  if (!slices.length) return 0;
  if (T <= slices[0].T) return sviIV(slices[0].p, k, slices[0].T);
  const last = slices[slices.length - 1];
  if (T >= last.T) return sviIV(last.p, k, last.T);
  for (let i = 0; i < slices.length - 1; i++) {
    const a = slices[i], b = slices[i + 1];
    if (T >= a.T && T <= b.T) {
      const wa = sviW(a.p, k), wb = sviW(b.p, k);
      const f = (T - a.T) / (b.T - a.T);
      const w = wa + f * (wb - wa);
      return w > 0 ? Math.sqrt(w / T) : 0;
    }
  }
  return 0;
}
