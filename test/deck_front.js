'use strict';
/*
 * 卡池只放「平衡／偏攻／偏防」三種做法（現在的自動製卡）vs 放整條攻防取捨線，編組推薦的結果差多少。
 * 讀 test/craft_front.js --json 的輸出（每張內建配方的取捨線），主色＝價值最高區域的顏色，數值 × 製卡倍率 9。
 *
 *   node test/deck_front.js <craft_front.json> [對手數] [每次毫秒] [重複] [auto|plain] [hard|brutal|倍數] [few]
 *   （hard／倍數：對手攻擊力調強；few：每張 1 格特性、9 種特性）
 *   auto：和介面一樣自動配特性（沒填特性格的配方假設 3 格、範圍左右最多 1）；plain：不裝特性，只比攻防與顏色
 */
const fs = require('fs');
const D = require('../src/deck.js');
const { makeOpp, HAVE, catalog } = require('./deck_bench.js');
const maps = require('../data/maps.json').recipes;
const [file, nOppS, msS, repS, modeS, hardS, fewS] = process.argv.slice(2);
const FEW = fewS === 'few', TRAITS_OK = FEW ? HAVE.filter((_, i) => i % 3 === 0) : HAVE; // few：每張 1 格特性、9 種特性
const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
const nOpp = +(nOppS || 8), MS = +(msS || 4000), REPS = +(repS || 3), AUTO = (modeS || 'auto') === 'auto';
const MULT = 9;
const mainOf = (rec) => { const zv = rec.zv.map((z) => Object.assign({}, z, { color: rec.board[z.keys[0]].t - 1 })); return zv.slice().sort((a, b) => b.atk + b.def - a.atk - a.def)[0].color; };
function poolOf(which) {
  const pool = [];
  for (const r of rows) {
    const color = mainOf(maps[r.name]);
    r[which].forEach(([fa, fd], k) => {
      const c = { id: r.name + ':' + which + k, name: r.name, recipe: r.name, colors: [color], atk: Math.round(fa * MULT), def: Math.round(fd * MULT), rl: 0, rr: 0, traits: [], on: true };
      if (AUTO) Object.assign(c, { auto: true, slots: FEW ? 1 : 3, assumed: true, flex: { rl: 1, rr: 1 } });
      pool.push(c);
    });
  }
  return pool;
}
const A = poolOf('three'), B = poolOf('front');
console.log('卡池：三種做法 ' + A.length + ' 張、整條取捨線 ' + B.length + ' 張（' + rows.length + ' 張配方）；' + (AUTO ? '自動配特性' : '不裝特性') + '、每次 ' + MS + ' ms × ' + REPS + ' 次');
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d > 1e-6) return 1; if (d < -1e-6) return -1; } return 0; };
const fmt = (k) => (k[0] === 2 ? '打贏・剩血 ' + (k[1] / 10).toFixed(1) + '%' : k[0] === 1 ? '沒打贏・扣血 ' + Math.round(k[1]).toLocaleString() : '撐不住');
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
function best(pool, opp, opts) {
  let b = null;
  for (let rep = 0; rep < REPS; rep++) {
    const r = rng(77 + rep), p = rep ? pool.slice().sort(() => r() - 0.5) : pool;
    const res = D.optimize(p, opp, Object.assign(AUTO ? { auto: { traits: TRAITS_OK, timeMs: MS, starts: 100000 } } : { limit: 1 }, opts));
    const k = D.rankOf(res.best, opts);
    if (!b || cmp(k, b) > 0) b = k;
  }
  return b;
}
let better = 0, same = 0, worse = 0;
for (let o = 0; o < nOpp; o++) {
  const { opp, level } = makeOpp(500 + o, A, hardS);
  const opts = { level, catalog, priority: 'hp', unique: true };
  const ka = best(A, opp, opts), kb = best(B, opp, opts), c = cmp(kb, ka);
  if (c > 0) better++; else if (c === 0) same++; else worse++;
  console.log('對手 ' + String(o + 1).padStart(2) + '（EVO ' + level + '）三種做法：' + fmt(ka).padEnd(16) + ' 整條取捨線：' + fmt(kb).padEnd(16) + (c > 0 ? ' ← 變好' : c < 0 ? ' （變差＝搜尋沒找到）' : ''));
}
console.log('整條取捨線比較好 ' + better + '、一樣 ' + same + '、比較差 ' + worse + '（比較差只可能是搜尋沒找到，因為它的卡池包含三種做法）');
