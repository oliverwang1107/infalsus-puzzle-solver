'use strict';
/*
 * GPU 原型用：把隨機編組（和 src/deck.js simulate 算出的答案）寫成純數字文字檔，給 deck_sim.cu 讀進去比對、量吞吐量。
 *   node proto/deck_gpu/export.js <輸出檔> [編組數] [種子]
 * 格式（空白分隔）：
 *   N
 *   每組：level colorPct near brk mul
 *         對手 5 張 × [color atk def rl rr nT (trig eff value color)×nT]
 *         我方 5 格 × [有無 color atk def rl rr nT (trig eff value color)×nT]
 *         答案 dealt taken healed hp lost baseA baseD foeD
 */
const fs = require('fs');
const path = require('path');
const D = require('../../src/deck.js');
const { makePool, makeOpp, HAVE, catalog } = require('../../test/deck_bench.js');
const TRIG = ['phaseStart', 'phaseEnd', 'phaseStartOrEnd', 'inPhase', 'outPhase', 'rangeEnter', 'rangeExit', 'rangePhaseStart', 'rangePhaseEnd', 'inRange', 'outRange'];
const EFF = ['damagePctAtk', 'healPctMaxHp', 'foeAtkDefDown', 'foeDefDown', 'foeAtkDown', 'atkDefUp', 'atkUp', 'defUp', 'critUp', 'foeAtkZeroUnless'];
const TRAIT_LIST = Object.values(catalog);

function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const out = process.argv[2] || 'decks.txt', N = +(process.argv[3] || 2000), seed = +(process.argv[4] || 1);
const r = rng(seed), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
const tr = (t) => { const d = typeof t === 'string' ? catalog[t] : t; return [TRIG.indexOf(d.trigger), EFF.indexOf(d.effect), +d.value || 0, d.color === undefined ? -1 : d.color]; };
// 偶爾用自訂特性（Boss 用的 critUp、foeAtkZeroUnless），確保兩種都有比對到
const randTrait = () => (r() < 0.06 ? { trigger: TRIG[ri(0, TRIG.length - 1)], effect: r() < 0.5 ? 'critUp' : 'foeAtkZeroUnless', value: ri(10, 300), color: ri(0, 4) } : TRAIT_LIST[ri(0, TRAIT_LIST.length - 1)].name);
const lines = [String(N)];
for (let k = 0; k < N; k++) {
  const pool = makePool(seed * 1000 + k, 8);
  const { opp, level } = makeOpp(seed * 1000 + k, pool);
  opp.forEach((o) => { if (r() < 0.3) o.traits.push(randTrait()); if (r() < 0.1) { o.atk = 0; o.def = 0; } });
  const opts = { level, colorPct: r() < 0.8 ? 5 : ri(0, 10), near: r() < 0.5 ? 0 : ri(0, 30), brk: r() < 0.5 ? 0 : ri(0, 20), stack: r() < 0.7 ? 'add' : 'mul', catalog };
  const picks = [0, 1, 2, 3, 4].map(() => {
    if (r() < 0.12) return null;
    const c = pool[ri(0, pool.length - 1)], n = ri(0, 3), t = [];
    for (let j = 0; j < n; j++) t.push(r() < 0.9 ? HAVE[ri(0, HAVE.length - 1)] : randTrait());
    return { card: Object.assign({}, c, { traits: t, rl: ri(0, 4), rr: ri(0, 4) }), color: r() < 0.05 ? -1 : c.colors[0] };
  });
  const res = D.simulate(picks, opp, opts);
  const L = [level, opts.colorPct, opts.near, opts.brk, opts.stack === 'mul' ? 1 : 0];
  for (const o of opp) { const ts = o.traits.map(tr); L.push(o.color, o.atk, o.def, o.rl, o.rr, ts.length, ...ts.flat()); }
  for (const p of picks) {
    if (!p) { L.push(0); continue; }
    const ts = p.card.traits.map(tr); L.push(1, p.color, p.card.atk, p.card.def, p.card.rl, p.card.rr, ts.length, ...ts.flat());
  }
  L.push(res.dealt, res.taken, res.healed, res.hp, res.lost, res.baseAtk, res.baseDef, res.foeBaseDef);
  lines.push(L.join(' '));
}
fs.writeFileSync(path.resolve(out), lines.join('\n') + '\n');
console.log('寫了 ' + N + ' 組到 ' + out);
