'use strict';
/*
 * 引擎的「已知下界」（settings.lowerBound）：JS、WASM、原生三個引擎逐題比對。
 *   - 下界略低於最佳值：最佳值必須一樣、一樣有跑完（證明最佳），節點數只會變少；
 *   - 下界高於最佳值：回報沒有更好的（沒有擺放），而且有跑完；
 *   - 沒給下界：和以前完全一樣（JS 與 WASM 的節點數相同，見 wasm.test.js）。
 *   node test/lowerbound.test.js [--no-native] [--no-wasm]
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Solver = require('../src/solver.js');
const { randomProblem } = require('./random_problem.js').makeRandom(424242);
const args = process.argv.slice(2);
const engines = [['JS', undefined]];
if (!args.includes('--no-wasm')) engines.push(['WASM', require('../src/solver_wasm.js').loadSync(fs.readFileSync(path.join(__dirname, '..', 'wasm', 'solver.wasm')), () => {})]);
const Native = require('../src/solver_native.js');
if (!args.includes('--no-native') && Native.available()) engines.push(['原生', Native.engineSync({ threads: 4 })]);

let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } }
console.log('引擎的已知下界（' + engines.map((e) => e[0]).join('、') + '）');
const withLb = (prob, lb) => Object.assign({}, prob, { settings: Object.assign({}, prob.settings, { lowerBound: lb }) });
const stats = {};
let n = 0;
const probs = [];
for (let t = 0; t < 160 && probs.length < 90; t++) {
  const prob = randomProblem();
  if (!prob.zones.length) continue;
  let S; try { S = Solver.prepare(prob); } catch (e) { continue; }
  if (S.PL.length > 400) continue;
  const base = Solver.solve(prob, { timeLimitMs: 20000 });
  if (!base.finished || !base.pieces.length || !(base.internal > 1e-6)) continue;
  probs.push({ prob, base });
}
for (const [name, engine] of engines) {
  const st = stats[name] = { n: 0, below: 0, above: 0, nodes0: 0, nodes1: 0, bad: [] };
  for (const { prob, base } of probs) {
    st.n++;
    const r0 = Solver.solve(prob, { timeLimitMs: 20000, engine });
    const lbLow = base.internal * (1 - 1e-9) - 1e-6;
    const r1 = Solver.solve(withLb(prob, lbLow), { timeLimitMs: 20000, engine });
    const r2 = Solver.solve(withLb(prob, base.internal * 1.0001 + 1), { timeLimitMs: 20000, engine });
    st.nodes0 += r0.nodes; st.nodes1 += r1.nodes;
    if (Math.abs(r1.value - base.value) < 1e-6 && r1.finished) st.below++; else st.bad.push('下界略低：值 ' + r1.value + ' ≠ ' + base.value + ' 或沒跑完');
    if (!r2.pieces.length && r2.finished) st.above++; else st.bad.push('下界高於最佳：還有擺放（值 ' + r2.value + '）或沒跑完');
    if (name !== '原生' && r1.nodes > r0.nodes) st.bad.push('有下界反而節點變多：' + r0.nodes + ' → ' + r1.nodes);
  }
  console.log('   ' + name + '：' + st.n + ' 題，節點數 ' + st.nodes0 + ' → ' + st.nodes1 + '（有下界）');
}
for (const [name] of engines) {
  const st = stats[name];
  check(name + '：下界略低於最佳時最佳值不變且證明完；高於最佳時回報沒有更好的；節點不會變多', () => {
    assert.ok(st.n > 50, '題目太少：' + st.n);
    assert.deepStrictEqual(st.bad.slice(0, 3), []);
  });
}
if (stats.WASM) check('JS 與 WASM：有下界時節點數也完全一樣', () => {
  const W = engines.find((e) => e[0] === 'WASM')[1];
  for (const { prob, base } of probs.slice(0, 40)) {
    const p = withLb(prob, base.internal * (1 - 1e-9) - 1e-6);
    const a = Solver.solve(p, { timeLimitMs: 20000 }), b = Solver.solve(p, { timeLimitMs: 20000, engine: W });
    assert.strictEqual(b.nodes, a.nodes, '節點數不同');
  }
});
console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
process.exit(fail ? 1 : 0);
