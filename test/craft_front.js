'use strict';
/*
 * 量測：每張內建配方的「攻防取捨線」（攻和防都不輸別人的做法）有多少種，
 * 現在自動製卡只解「平衡／偏攻／偏防」三種，會漏掉哪些。
 *
 *   node test/craft_front.js [--time 5000] [--only 名稱,名稱] [--json out.json] [--engine wasm|js]
 *
 * 做法（固定效能 100，所以最終值＝基礎值 × 懲罰倍率）：
 *   對每個懲罰上限 p（0…cap−1）：從「基礎攻擊至少 a＝0」開始解「偏防」，得到基礎攻擊 A'，
 *   下一個門檻跳到「比 A' 大的下一個可能的基礎攻擊（區域攻擊的子集合和）」，直到無解。
 *   取捨線上任何一點 (A*×m, D*×m)：在 p＝它的懲罰、a＝A* 那一次一定會解出攻防都不比它差的擺法，所以這樣掃不會漏。
 *   （偏防＝防 ×1＋攻 ×0.001，極端情況可能拿防禦的一點點換很多攻擊；這裡忽略。）
 */
const fs = require('fs');
const path = require('path');
const Solver = require('../src/solver.js');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const TIME = +arg('time', 5000);
const ONLY = arg('only') ? arg('only').split(',') : null;

const maps = require('../data/maps.json').recipes;
const inv = require('../data/particles.json');
const offToAxial = (c, row) => [c, row - ((c - (c & 1)) >> 1)];
const ax = (k) => { const [c, row] = k.split(',').map(Number); return offToAxial(c, row); };
// 自動製卡預設用固定效能 100（×製卡倍率）：每種粒子只看數量
const stacks = inv.stacks.filter((s) => !s.extra).map((s) => ({ color: s.color, cells: s.shape, effs: [{ v: 100, n: String(s.effText).split(',').reduce((a, x) => a + (+x.split('x')[1] || 1), 0) }] }));

function problemOf(rec, extra) {
  const t = rec.task || {}, gw = {};
  for (const k of ['disc', 'overlap', 'out']) { const n = Math.max(0, Math.min(9, Math.floor(+(t.gw || {})[k] || 0))); if (n > 0) gw[k] = n; }
  const zones = rec.zv.map((z, i) => ({ color: rec.board[z.keys[0]].t - 1, cells: z.keys.map(ax), atk: z.atk || 0, def: z.def || 0, name: 'Z' + (i + 1) }));
  return {
    cells: Object.keys(rec.board).map(ax), zones, stacks,
    settings: Object.assign({ limit: rec.limit || 8, rotation: !!t.rotation, allowOverlap: !!t.overlap || !!gw.overlap, allowOutside: !!t.outside || !!gw.out, globalWaive: gw, penaltyCap: Math.max(1, t.cap | 0 || 3), wAtk: 1, wDef: 1 }, extra),
  };
}
const GOALS = { balanced: { wAtk: 1, wDef: 1 }, atk: { wAtk: 1, wDef: 0.001 }, def: { wAtk: 0.001, wDef: 1 } };

let engine;
if (arg('engine', 'wasm') === 'wasm') engine = require('../src/solver_wasm.js').loadSync(fs.readFileSync(path.join(__dirname, '..', 'wasm', 'solver.wasm')), () => {});

const log = [];
function solve(rec, extra, tag) {
  const prob = problemOf(rec, extra);
  const t0 = Date.now();
  const r = Solver.solve(prob, { timeLimitMs: TIME, engine });
  const ms = Date.now() - t0;
  const sc = r.score;
  const e = { tag, ms, finished: r.finished, nodes: r.nodes, ok: !!(sc && sc.valid && r.pieces.length), A: sc ? sc.atk : 0, D: sc ? sc.def : 0, fa: sc ? sc.finalAtk : 0, fd: sc ? sc.finalDef : 0, P: sc ? sc.Peff : 0 };
  log.push(e);
  return e;
}
function pareto(pts) {
  const out = pts.filter((p) => p.ok && p.fa > 0 && p.fd > 0).filter((p, i, a) => !a.some((q, j) => j !== i && q.fa >= p.fa - 1e-6 && q.fd >= p.fd - 1e-6 && (q.fa > p.fa + 1e-6 || q.fd > p.fd + 1e-6 || j < i)));
  return out.sort((a, b) => a.fa - b.fa);
}

const rows = [];
for (const [name, rec] of Object.entries(maps)) {
  if (ONLY && !ONLY.includes(name)) continue;
  const t0 = Date.now();
  const three = Object.entries(GOALS).map(([g, w]) => solve(rec, w, g));
  const prob = problemOf(rec);
  const cap = prob.settings.penaltyCap;
  // 可能的基礎攻擊（區域攻擊的子集合和）
  const sums = new Set([0]);
  for (const z of prob.zones) if (z.atk > 0) for (const s of [...sums]) sums.add(s + z.atk);
  const sorted = [...sums].sort((a, b) => a - b);
  const sweep = [];
  for (let p = 0; p < cap; p++) {
    let a = 0;
    for (let guard = 0; guard < 400; guard++) {
      const e = solve(rec, { wAtk: 0.001, wDef: 1, minBaseAtk: a, maxPenalty: p }, 'p' + p + ' a≥' + a);
      if (!e.ok) break;
      sweep.push(e);
      const next = sorted.find((s) => s > e.A + 1e-9);
      if (next === undefined) break;
      a = next;
    }
  }
  const front = pareto(three.concat(sweep));
  const f3 = pareto(three);
  // 取捨線上每一點：只用三種做法時，攻擊不低於它的做法裡防禦最多少掉多少
  const loss = front.map((f) => { const c = f3.filter((q) => q.fa >= f.fa - 1e-6); return c.length ? 1 - Math.max(...c.map((q) => q.fd)) / f.fd : 1; });
  const sub = log.filter((x) => x.tag && rows.every((r) => !r.entries.includes(x)));
  const entries = three.concat(sweep);
  const row = { name, zones: prob.zones.length, cap, solves: entries.length, ms: Date.now() - t0, timeouts: entries.filter((x) => !x.finished).length, maxMs: Math.max(...entries.map((x) => x.ms)), front: front.map((f) => [Math.round(f.fa), Math.round(f.fd), f.P]), three: f3.map((f) => [Math.round(f.fa), Math.round(f.fd), f.P]), worstLoss: Math.max(0, ...loss), missed: front.filter((f) => !f3.some((q) => Math.abs(q.fa - f.fa) < 1e-6 && Math.abs(q.fd - f.fd) < 1e-6)).length, entries };
  void sub;
  rows.push(row);
  console.log(`${name.padEnd(10)} 區域 ${String(row.zones).padStart(2)}  解 ${String(row.solves).padStart(3)} 次 ${String(row.ms).padStart(6)} ms（最久 ${row.maxMs} ms、逾時 ${row.timeouts}）  取捨線 ${row.front.length} 點，三種做法涵蓋 ${row.front.length - row.missed}，漏掉的點防禦最多少 ${(row.worstLoss * 100).toFixed(1)}%`);
}
const all = rows.flatMap((r) => r.entries);
const q = (arr, f) => { const s = arr.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(f * s.length))]; };
const ms = all.map((x) => x.ms);
console.log(`\n共 ${all.length} 次求解：中位 ${q(ms, 0.5)} ms、90% ${q(ms, 0.9)} ms、99% ${q(ms, 0.99)} ms、最久 ${Math.max(...ms)} ms；逾時 ${all.filter((x) => !x.finished).length} 次`);
console.log(`取捨線總點數 ${rows.reduce((a, r) => a + r.front.length, 0)}，三種做法涵蓋 ${rows.reduce((a, r) => a + r.front.length - r.missed, 0)}`);
if (arg('json')) fs.writeFileSync(arg('json'), JSON.stringify(rows.map((r) => Object.assign({}, r, { entries: r.entries.map((e) => [e.tag, e.ms, e.finished ? 1 : 0, Math.round(e.fa), Math.round(e.fd)]) })), null, 1));
