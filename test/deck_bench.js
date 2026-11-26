'use strict';
/*
 * 編組搜尋的量測（合成資料：14 張配方 × 能做的顏色 × 幾種做法，像自動製卡的結果；對手隨機）。
 *
 *   node test/deck_bench.js sim                      # 模擬器吞吐量（次／秒）
 *   node test/deck_bench.js quality [對手數] [種子] [預算毫秒,…] [重複]
 *       每個對手：用不同預算跑自動配特性的爬山（optimizeAuto），重複幾次（打散卡池順序＝不同起點），
 *       看「4 秒」和「更久／更多次」找到的最佳差多少。
 *   node test/deck_bench.js space                    # 搜尋空間有多大
 */
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t;
// 「我有的特性」：每個名字取最高階（範圍精神強化除外），和介面預設一樣
const bases = new Map(); for (const t of TRAITS.traits) { const b = D.traitBase(t.name); if (b !== '範圍精神強化') bases.set(b, t.name); }
const HAVE = [...bases.values()];

function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

// 一張配方 → 幾張候選卡（同色裡攻、防、特性格、範圍互不支配）
function makePool(seed, nRecipes, maxSlots) {
  const r = rng(seed), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const pool = [];
  for (let k = 0; k < (nRecipes || 14); k++) {
    const main = ri(0, 4), colors = [main];
    for (let c = 0; c < 5; c++) if (c !== main && r() < 0.25) colors.push(c);
    const A = ri(15, 60) * 1000, Dd = ri(15, 60) * 1000; // ×9 之後的量級
    for (const color of colors) {
      const nv = ri(2, 6);
      for (let v = 0; v < nv; v++) {
        const t = nv === 1 ? 0.5 : v / (nv - 1), f = 0.75 + 0.25 * Math.sin(Math.PI * t);
        pool.push({ id: 'r' + k + 'c' + color + 'v' + v, name: 'R' + k, recipe: 'R' + k, colors: [color], atk: Math.round(A * (0.4 + 0.6 * t) * f), def: Math.round(Dd * (1 - 0.6 * t) * f),
          rl: ri(0, 2), rr: ri(0, 2), slots: Math.min(maxSlots || 3, ri(1, 3)), traits: [], auto: true, on: true });
      }
    }
  }
  return pool;
}
// 對手：五張隨機，每張 1～2 個特性。scale 讓「把最強五張直接排上去」大約打到 70～130%
function makeOpp(seed, pool, hard) {
  const r = rng(seed * 7919 + 1), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const opp = [];
  for (let i = 0; i < 5; i++) {
    const tr = [TRAITS.traits[ri(0, TRAITS.traits.length - 1)].name]; if (r() < 0.5) tr.push(TRAITS.traits[ri(0, TRAITS.traits.length - 1)].name);
    opp.push({ color: ri(0, 4), atk: ri(10, 100), def: ri(10, 100), rl: ri(0, 2), rr: ri(0, 2), traits: tr });
  }
  const top = pool.slice().sort((a, b) => b.atk + b.def - a.atk - a.def);
  const seen = new Set(), picks = [];
  for (const c of top) if (picks.length < 5 && !seen.has(c.recipe)) { seen.add(c.recipe); picks.push({ card: Object.assign({}, c, { traits: [] }), color: c.colors[0] }); }
  const level = ri(4, 10);
  const base = D.simulate(picks, opp, { level, catalog });
  const k = base.dealt / base.foeBaseDef * (0.7 + 0.6 * r());
  for (const o of opp) { o.atk = Math.round(o.atk * k * 0.6); o.def = Math.round(o.def * k); }
  if (hard) { // hard：攻擊力調到「最強五張直接排上去」會被打掉 90～170% 的血；brutal：再 ×4（特性配得再好也到不了 100%）
    const b2 = D.simulate(picks, opp, { level, catalog });
    const h = (0.9 + 0.8 * r()) * b2.baseDef / Math.max(1, b2.taken) * (hard === 'brutal' ? 4 : +hard > 0 ? +hard : 1);
    for (const o of opp) o.atk = Math.round(o.atk * h);
  }
  return { opp, level };
}
const keyOf = (res, opts) => (res ? D.rankOf(res, opts) : [-1]);
const fmtKey = (k) => (k[0] === 2 ? '打贏・剩血 ' + (k[1] / 10).toFixed(1) + '%' : k[0] === 1 ? '沒打贏・扣血 ' + Math.round(k[1]) : '撐不住');
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d > 1e-6) return 1; if (d < -1e-6) return -1; } return 0; };

const mode = require.main === module ? process.argv[2] || 'sim' : '';
if (mode === 'sim') {
  const pool = makePool(1);
  const { opp, level } = makeOpp(1, pool);
  const r = rng(5);
  const mk = () => [0, 1, 2, 3, 4].map(() => { const c = pool[Math.floor(r() * pool.length)]; const tr = []; for (let j = 0; j < c.slots; j++) tr.push(HAVE[Math.floor(r() * HAVE.length)]); return { card: Object.assign({}, c, { traits: tr }), color: c.colors[0] }; });
  const decks = []; for (let i = 0; i < 2000; i++) decks.push(mk());
  const opts = { level, catalog, priority: 'hp' };
  let n = 0, t0 = Date.now(), sink = 0;
  while (Date.now() - t0 < 3000) { for (const d of decks) { sink += D.simulate(d, opp, opts).hp; n++; } }
  const ms = Date.now() - t0;
  console.log('JS simulate：' + Math.round(n / ms * 1000).toLocaleString() + ' 次／秒（單執行緒，每次 5 張、每張 1～3 個特性）' + (sink > 0 ? '' : ''));
} else if (mode === 'space') {
  const pool = makePool(1);
  const recipes = new Set(pool.map((c) => c.recipe)).size;
  const perRecipe = pool.length / recipes;
  const loadouts = (s) => { let t = 0; const n = HAVE.length; const C = (a, b) => { let x = 1; for (let i = 0; i < b; i++) x = x * (a - i) / (i + 1); return x; }; for (let k = 0; k <= s; k++) t += C(n, k); return t; };
  const perm = 14 * 13 * 12 * 11 * 10;
  console.log('卡池 ' + pool.length + ' 張候選（' + recipes + ' 張配方，平均每張配方 ' + perRecipe.toFixed(1) + ' 種顏色×做法）；可裝特性 ' + HAVE.length + ' 種');
  console.log('挑 5 張不同配方排進 5 格：' + perm.toLocaleString() + ' × 每格的做法 ' + perRecipe.toFixed(1) + '^5 ≈ ' + (perm * Math.pow(perRecipe, 5)).toExponential(2));
  console.log('每張卡 3 格特性的裝法（同名不重複）：' + loadouts(3).toLocaleString() + ' → 五張 ≈ ' + Math.pow(loadouts(3), 5).toExponential(2));
  console.log('全部 ≈ ' + (perm * Math.pow(perRecipe, 5) * Math.pow(loadouts(3), 5)).toExponential(2) + ' 種編組');
} else if (mode === 'quality') {
  const nOpp = +(process.argv[3] || 6), seed = +(process.argv[4] || 1), hard = process.argv[7];
  const budgets = (process.argv[5] || '4000,30000').split(',').map(Number);
  const reps = +(process.argv[6] || 3);
  // few：每張最多 1 格特性、只有 9 種特性可裝（比較像特性資料還很少的情況）
  const few = process.argv[8] === 'few', have = few ? HAVE.filter((_, i) => i % 3 === 0) : HAVE;
  const pool = makePool(seed, 14, few ? 1 : 3);
  for (let o = 0; o < nOpp; o++) {
    const { opp, level } = makeOpp(seed * 100 + o, pool, hard);
    const opts = { level, catalog, priority: 'hp', unique: true };
    const out = [];
    for (const ms of budgets) {
      for (let rep = 0; rep < reps; rep++) {
        const r = rng(1000 + rep), p = rep === 0 ? pool : pool.slice().sort(() => r() - 0.5);
        const t0 = Date.now();
        const res = D.optimize(p, opp, Object.assign({ auto: { traits: have, timeMs: ms, starts: 100000 } }, opts));
        const key = keyOf(res.best, opts);
        out.push({ ms, rep, key, tried: res.tried, starts: res.starts, took: Date.now() - t0 });
      }
    }
    let best = out[0].key; for (const x of out) if (cmp(x.key, best) > 0) best = x.key;
    console.log('對手 ' + (o + 1) + '（EVO ' + level + '）最佳：' + fmtKey(best));
    for (const x of out) console.log('   ' + String(x.ms).padStart(6) + ' ms #' + x.rep + '  ' + fmtKey(x.key).padEnd(18) + (cmp(x.key, best) === 0 ? ' ＝最佳' : ' 差 ' + (x.key[0] === best[0] ? (x.key[0] === 2 ? (best[1] !== x.key[1] ? '剩血 ' + ((best[1] - x.key[1]) / 10).toFixed(1) + '%' : '扣血 ' + ((best[2] - x.key[2]) / best[2] * 100).toFixed(2) + '%') : '扣血 ' + ((best[1] - x.key[1]) / best[1] * 100).toFixed(2) + '%') : '一級')) + '  試 ' + x.tried.toLocaleString() + ' 種・' + x.starts + ' 個起點・' + Math.round(x.tried / x.took * 1000).toLocaleString() + ' 次／秒');
    console.log(JSON.stringify({ o, level, best, out: out.map((x) => [x.ms, x.rep, x.key]) }));
  }
}
module.exports = { makePool, makeOpp, HAVE, catalog };
