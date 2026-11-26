'use strict';
/*
 * 自動製卡的時間花在哪裡：照 app.template.html 的 runCraft／craftPlan／craftProblem／solveBest 流程
 * （能做的顏色 × 平衡／偏攻／偏防 × 特性格／範圍門檻，含「順便達到就跳過、解不出來的更嚴也跳過」），逐次記錄。
 * 配方用內建的板子，特性格／範圍／轉色／主色用固定種子合成（內建配方沒填這些）；粒子用內建 30 種、固定效能 100。
 *
 *   node test/craft_bench.js [--engine native|wasm] [--threads 24] [--time 10000] [--n 14] [--out log.jsonl] [--par 8]
 *   --par N：所有門檻鏈丟進工作池、同時跑 N 條（每次求解用 --threads 個執行緒）
 *   （--out 的檔案已經有的配方會跳過：可以中斷後續跑）
 */
const fs = require('fs');
const path = require('path');
const Solver = require('../src/solver.js');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const ENGINE = arg('engine', 'native'), THREADS = +arg('threads', 24), PER = +arg('time', 10000), NREC = +arg('n', 14), OUT = arg('out');
const Native = ENGINE === 'native' ? require('../src/solver_native.js') : null;
const Wasm = ENGINE === 'wasm' ? require('../src/solver_wasm.js').loadSync(fs.readFileSync(path.join(__dirname, '..', 'wasm', 'solver.wasm')), () => {}) : null;

const maps = require('../data/maps.json').recipes;
const inv = require('../data/particles.json');
const offToAxial = (c, row) => [c, row - ((c - (c & 1)) >> 1)];
const ax = (k) => { const [c, row] = k.split(',').map(Number); return offToAxial(c, row); };
const stacks = inv.stacks.filter((s) => !s.extra).map((s) => ({ color: s.color, cells: s.shape, effs: [{ v: 100, n: String(s.effText).split(',').reduce((a, x) => a + (+x.split('x')[1] || 1), 0) }] }));
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

// 合成「使用者那樣」的配方資料：主色＝價值最高區域的顏色；部分區域給特性格／範圍；部分異色區域可轉色
function synth(name, rec, k) {
  const r = rng(1000 + k);
  const zv = rec.zv.map((z) => Object.assign({}, z, { color: rec.board[z.keys[0]].t - 1 }));
  const main = zv.slice().sort((a, b) => b.atk + b.def - a.atk - a.def)[0].color;
  const big = k === 0; // 第一張做成最大的：特性格 3、範圍左右 4、5 色
  for (const z of zv) {
    z.slot = r() < (big ? 0.5 : 0.3) ? 1 : 0; z.rl = r() < (big ? 0.5 : 0.25) ? (r() < 0.3 ? 2 : 1) : 0; z.rr = r() < (big ? 0.5 : 0.25) ? (r() < 0.3 ? 2 : 1) : 0;
    z.turn = z.color !== main && r() < (big ? 1 : 0.15);
  }
  return { name, rec, zv, main, limit: rec.limit || 8, task: rec.task || {} };
}
function infoOf(s) {
  const sum = (key) => s.zv.reduce((a, z) => a + (z[key] | 0), 0);
  const slot = Math.min(3, sum('slot')), rl = Math.min(4, sum('rl')), rr = Math.min(4, sum('rr'));
  return { main: s.main, slot, rl, rr, real: !!(slot || rl || rr), turns: [...new Set(s.zv.filter((z) => z.turn && z.color !== s.main).map((z) => z.color))] };
}
function planOf(s) {
  const info = infoOf(s), points = [];
  if (info.real) {
    for (let a = 0; a <= info.slot; a++) for (let l = 0; l <= info.rl; l++) for (let r = 0; r <= info.rr; r++) points.push([a, l, r]);
    points.sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]) || b[0] - a[0]);
  } else points.push([0, 0, 0]);
  return { info, colors: [info.main].concat(info.turns), points };
}
const GOALS = { balanced: [1, 1], atk: [1, 0.001], def: [0.001, 1] };
// = craftProblem（useMission 關）→ buildProblem
function problemOf(s, v) {
  const t = s.task, gw = {};
  for (const k of ['disc', 'overlap', 'out']) { const n = Math.max(0, Math.min(9, Math.floor(+(t.gw || {})[k] || 0))); if (n > 0) gw[k] = n; }
  const want = v.want >= 0 ? v.want : -1, col = want >= 0 && want !== s.main ? 1 : 0;
  const zones = s.zv.map((z, i) => ({ color: z.color, cells: z.keys.map(ax), atk: z.atk || 0, def: z.def || 0, name: 'Z' + (i + 1), must: false, waive: 0, wtype: 'all', slot: z.slot | 0, rl: z.rl | 0, rr: z.rr | 0, turn: !!z.turn, col: col && z.turn && z.color === want ? 1 : 0 }));
  const [wAtk, wDef] = GOALS[v.goal];
  return {
    cells: Object.keys(s.rec.board).map(ax), zones, stacks,
    settings: { limit: Math.max(1, s.limit | 0), rotation: !!t.rotation, fixEff: true, allowOverlap: !!t.overlap || !!gw.overlap, allowOutside: !!t.outside || !!gw.out, globalWaive: gw, penaltyCap: Math.max(1, t.cap | 0 || 3), wAtk, wDef,
      minBaseDef: 0, minBaseAtk: 0, minSlots: v.slots, minRangeL: v.rl, minRangeR: v.rr, wantColor: want, baseColor: s.main },
  };
}
function engineCall(prob, ms, calls) {
  const t0 = Date.now();
  const done = (r) => { const status = r.finished ? 'proved' : 'timeout'; calls.push({ ms: Date.now() - t0, status, limit: ms }); return { r, status }; };
  if (Native) return Native.solveAsync(prob, { threads: THREADS, timeLimitMs: ms }).then(done);
  return Promise.resolve(done(Solver.solve(prob, { timeLimitMs: ms, engine: Wasm })));
}
async function solveBest(prob, per, calls) {
  const need = { slot: prob.settings.minSlots, rl: prob.settings.minRangeL, rr: prob.settings.minRangeR, col: prob.settings.wantColor >= 0 && prob.settings.wantColor !== prob.settings.baseColor ? 1 : 0 };
  if (need.slot || need.rl || need.rr || need.col) return Solver.solveTraits(prob, need, (pb, ms) => engineCall(pb, ms, calls), { limitMs: per });
  return engineCall(prob, per, calls);
}
const le3 = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] <= b[2];

// 一條門檻鏈＝一張配方 × 一個顏色 × 一個目標（鏈內的跳過規則要照順序；鏈與鏈之間互相獨立）
async function runChain(s, plan, color, goal) {
  const solved = [], dead = [], rows = []; let skipped = 0;
  for (const q of plan.points) {
    if (solved.some((x) => le3(x.q, q) && le3(q, x.got)) || dead.some((d) => le3(d, q))) { skipped++; continue; }
    const v = { color, goal, want: color !== plan.info.main ? color : -1, slots: q[0], rl: q[1], rr: q[2] };
    const prob = problemOf(s, v);
    const sub = [], ts = Date.now();
    const res = await solveBest(prob, PER, sub);
    const r = res.r, row = { color, goal, q, ms: Date.now() - ts, status: res.status, engineCalls: sub.length, engineTimeouts: sub.filter((x) => x.status !== 'proved').length };
    if (!r || !r.pieces || !r.pieces.length) { dead.push(q); row.dead = 1; rows.push(row); continue; }
    const S = Solver.prepare(prob), sc = Solver.scoreExplicit(S, r.pieces.map((p) => ({ color: p.color, cells: p.cells, eff: p.eff })));
    const tt = Solver.traitTotals(prob, sc.completeZones), got = [Math.min(3, tt.slot), Math.min(4, tt.rl), Math.min(4, tt.rr)];
    solved.push({ q, got }); row.got = got; row.fa = Math.round(sc.finalAtk); row.fd = Math.round(sc.finalDef);
    rows.push(row);
  }
  return { rows, skipped };
}
const PAR = +arg('par', 1);

(async () => {
  const done = new Set();
  if (OUT && fs.existsSync(OUT)) for (const l of fs.readFileSync(OUT, 'utf8').split('\n')) if (l.trim()) done.add(JSON.parse(l).name);
  const list = Object.entries(maps).slice(0, NREC).map(([n, r], k) => synth(n, r, k));
  console.log(`引擎 ${ENGINE}${Native ? ' ×' + THREADS : ''}、每次上限 ${PER} ms、${list.length} 張配方${PAR > 1 ? '、同時跑 ' + PAR + ' 條門檻鏈' : ''}`);
  if (PAR > 1) { // 所有配方的所有門檻鏈丟進同一個工作池
    const chains = [];
    for (const s of list) { const plan = planOf(s); for (const color of plan.colors) for (const goal of Object.keys(GOALS)) chains.push({ s, plan, color, goal }); }
    chains.sort((a, b) => b.plan.points.length - a.plan.points.length); // 長的先開始
    const t0 = Date.now(); let next = 0; const all = [];
    await Promise.all(Array.from({ length: PAR }, async () => { while (next < chains.length) { const c = chains[next++]; const r = await runChain(c.s, c.plan, c.color, c.goal); all.push(...r.rows.map((x) => Object.assign({ name: c.s.name }, x))); } }));
    const ms = Date.now() - t0;
    console.log(`${chains.length} 條鏈、解 ${all.length} 次：總共 ${(ms / 1000).toFixed(1)} 秒；沒證明最佳 ${all.filter((x) => x.status !== 'proved').length} 次`);
    if (OUT) fs.appendFileSync(OUT, JSON.stringify({ par: PAR, threads: THREADS, ms, rows: all }) + '\n');
    return;
  }
  for (const s of list) {
    if (done.has(s.name)) continue;
    const plan = planOf(s), t0 = Date.now(), rows = [];
    let skipped = 0;
    for (const color of plan.colors) for (const goal of Object.keys(GOALS)) { const r = await runChain(s, plan, color, goal); rows.push(...r.rows); skipped += r.skipped; }
    const ms = Date.now() - t0;
    const line = { name: s.name, info: plan.info, colors: plan.colors.length, points: plan.points.length, maxSolves: plan.colors.length * 3 * plan.points.length, solves: rows.length, skipped, ms, timeouts: rows.filter((x) => x.status !== 'proved').length, rows };
    console.log(`${s.name.padEnd(10)} ${plan.colors.length} 色 × 3 × ${String(plan.points.length).padStart(3)} 門檻＝上限 ${String(line.maxSolves).padStart(4)}；實際解 ${String(rows.length).padStart(4)}（跳過 ${skipped}）・${(ms / 1000).toFixed(1).padStart(6)} 秒・沒證明最佳 ${line.timeouts} 次・最久 ${Math.max(0, ...rows.map((x) => x.ms))} ms`);
    if (OUT) fs.appendFileSync(OUT, JSON.stringify(line) + '\n');
  }
})().catch((e) => { console.error(e); process.exit(1); });
