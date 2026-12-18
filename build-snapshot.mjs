// scripts/snapshot.mjs — pull the live Deribit chain, write snapshot.json
// (the fallback the page uses when the API cannot be reached) and print the
// calibration table that goes into README.md.
//
//   node scripts/snapshot.mjs
//
// No key, no dependencies.

import { writeFileSync } from 'node:fs';
import { loadLive } from './pipeline.js';

const assets = ['BTC', 'ETH'];
const snapshot = {};
const rows = [];

for (const asset of assets) {
  const d = await loadLive(asset);
  snapshot[asset] = {
    spot: d.spot,
    ts: d.ts,
    slices: d.slices.map(s => ({
      expiry: s.expiry,
      expiryMs: s.expiryMs,
      T: s.T,
      F: s.F,
      Fpar: s.Fpar,
      points: s.pts.map(p => ({
        K: p.K, k: p.k, iv: p.iv, type: p.type, oi: p.oi,
        mid: p.mid, bid: p.bid, ask: p.ask,
        ivBid: p.ivBid, ivAsk: p.ivAsk, markIv: p.markIv
      }))
    }))
  };

  console.log(`\n=== ${asset}   spot ${d.spot.toFixed(2)}   ${d.slices.length} expiries, ${d.quoteCount} quotes`);
  console.log('| expiry | days | forward | quotes | ATM IV | SVI RMSE | worst | g min | butterfly | calendar |');
  console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of d.slices) {
    const cal = d.cal.find(c => c.from === s.expiry);
    const calTxt = cal && cal.noOverlap ? 'n/a' : cal && cal.drop > 0 ? 'crossing' : 'clean';
    const bf = s.execViol === 0 ? (s.midViol ? `${s.midViol} mid` : 'clean') : `${s.execViol} exec`;
    console.log(`| ${s.expiry} | ${(s.T * 365).toFixed(1)} | ${s.F.toFixed(0)} | ${s.pts.length} | ` +
      `${(s.atmIV * 100).toFixed(1)}% | ${(s.rmse * 100).toFixed(2)} | ${(s.maxAbs * 100).toFixed(2)} | ` +
      `${s.gMin.toFixed(2)} | ${bf} | ${calTxt} |`);
    rows.push({ asset, ...s, p: undefined, pts: undefined, resid: undefined });
  }
  console.log(`median RMSE ${(d.medianRmse * 100).toFixed(2)} vol pts · ` +
    `executable butterflies ${d.execViol} · mid-price ${d.midViol} · ` +
    `calendar crossings ${d.cal.filter(c => !c.noOverlap && c.drop > 0).length} · ` +
    `ATM 30d ${(d.atm30 * 100).toFixed(2)}%`);
}

writeFileSync(new URL('./snapshot.json', import.meta.url), JSON.stringify(snapshot));
writeFileSync(new URL('./.report.json', import.meta.url), JSON.stringify(rows, null, 1));
console.log('\nwrote snapshot.json and .report.json');
