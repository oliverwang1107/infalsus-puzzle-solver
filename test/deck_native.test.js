'use strict';
/*
 * 原生編組搜尋（deck_native/InFalsusDeck.exe）和 JS 的對照。沒有執行檔就跳過（要先 deck_native\build.cmd）。
 *   1) 只算不找：隨機題目（指定特性、自訂技能（舊格式和新格式：多個效果、自身的攻防下降、多次傷害、歸零的顏色條件）、
 *      Boss 技能、flex 假設卡、加算／乘算、NEAR／BREAK）× 隨機合法編組，
 *      原生的 CPU 版、GPU 版（有的話）算出的名次與數值和 JS 的 simulate＋rankOf 逐組一致。
 *   2) 搜尋：回傳的每一組都能被 DeckOpt.nativeDecode 解回來（同一配方一張、不裝同名特性、範圍在上限內）。
 *   3) 有模擬不了的技能：nativeInput 拒絕並說明原因（不會默默拿掉）。
 *   node test/deck_native.test.js [--exe 路徑]
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');
const args = process.argv.slice(2);
const EXE = (() => { const i = args.indexOf('--exe'); return i >= 0 ? args[i + 1] : path.join(__dirname, '..', 'deck_native', 'InFalsusDeck.exe'); })();
if (!fs.existsSync(EXE)) { console.log('找不到 ' + EXE + '（deck_native\\build.cmd），跳過原生編組搜尋測試'); process.exit(0); }
const BOSS = require('../data/boss_traits.json').traits;
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t; for (const t of BOSS) catalog[t.name] = t;
const BOSS_NAMES = BOSS.map((t) => t.name);
const NAMES = TRAITS.traits.map((t) => t.name);
const TRIGS = Object.keys(TRAITS.triggers);
const OLD_EFF = ['damagePctAtk', 'healPctMaxHp', 'foeAtkDefDown', 'foeDefDown', 'foeAtkDown', 'atkDefUp', 'atkUp', 'defUp', 'critUp', 'foeAtkZeroUnless'];
let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } }
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-native-'));

function makeCase(seed) {
  const r = rng(seed), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const zcol = () => { const x = r(); return x < 0.8 ? ri(0, 4) : x < 0.9 ? -1 : undefined; };
  // 模擬得了的自訂技能（side：'me' 我方卡、'foe' 對手）：一半舊格式、一半新格式（1～3 個效果）
  const custom = (side) => {
    for (let t = 0; t < 200; t++) {
      const trigger = TRIGS[ri(0, TRIGS.length - 1)];
      let sk;
      if (r() < 0.5) sk = { trigger, effect: OLD_EFF[ri(0, OLD_EFF.length - 1)], value: ri(10, 300), color: zcol() };
      else {
        const effects = [];
        for (let k = ri(1, 3); k > 0; k--) effects.push({ target: r() < 0.5 ? 'self' : 'foe', kind: D.KINDS[ri(0, D.KINDS.length - 1)], value: ri(5, 300), times: r() < 0.3 ? ri(2, 4) : 1, color: zcol() });
        sk = { trigger, effects };
      }
      if (!D.skillProblems([sk], catalog, side).length) return sk;
    }
    throw new Error('產生不出模擬得了的技能');
  };
  const pool = [];
  const nRec = ri(3, 9);
  for (let k = 0; k < nRec; k++) {
    const colors = [ri(0, 4)]; if (r() < 0.3) colors.push((colors[0] + ri(1, 4)) % 5);
    for (let v = 0; v < ri(1, 3); v++) {
      const c = { id: 'k' + k + 'v' + v, name: 'R' + k, recipe: 'R' + k, colors, atk: ri(5, 90) * 500, def: ri(5, 90) * 500, rl: ri(0, 2), rr: ri(0, 2), traits: [], on: true };
      const kind = r();
      if (kind < 0.6) { c.auto = true; c.slots = ri(0, 3); const nl = ri(0, Math.min(2, c.slots)); for (let j = 0; j < nl; j++) c.traits.push(NAMES[ri(0, NAMES.length - 1)]); }
      else if (kind < 0.8) { c.auto = true; c.assumed = true; c.slots = 3; c.rl = 0; c.rr = 0; c.flex = { rl: ri(0, 2), rr: ri(0, 2) }; }
      else { for (let j = 0; j < ri(0, 3); j++) c.traits.push(r() < 0.85 ? NAMES[ri(0, NAMES.length - 1)] : custom('me')); }
      pool.push(c);
    }
  }
  const opp = [0, 1, 2, 3, 4].map(() => { const tr = []; for (let j = 0; j < ri(0, 3); j++) { const x = r(); tr.push(x < 0.55 ? NAMES[ri(0, NAMES.length - 1)] : x < 0.75 ? BOSS_NAMES[ri(0, BOSS_NAMES.length - 1)] : custom('foe')); } return { color: ri(-1, 4), atk: r() < 0.1 ? '' : ri(10, 900) * 50, def: r() < 0.1 ? '' : ri(10, 900) * 80, rl: ri(0, 2), rr: ri(0, 2), traits: tr }; });
  const have = NAMES.filter(() => r() < 0.6);
  const opts = { level: ri(0, 10), colorPct: r() < 0.8 ? 5 : ri(0, 10), near: r() < 0.6 ? 0 : ri(0, 30), brk: r() < 0.6 ? 0 : ri(0, 20), minHp: r() < 0.8 ? 0 : ri(0, 50), priority: ((x) => (x < 0.5 ? 'hp' : x < 0.8 ? 'safe' : 'dmg'))(r()), minLow: r() < 0.7 ? 0 : ri(1, 80), foeExtra: r() < 0.6 ? 0 : ri(1, 60), unique: r() < 0.85, stack: r() < 0.7 ? 'add' : 'mul', catalog, auto: { traits: have, dup: r() < 0.2, timeMs: 300 } };
  return { pool, opp, opts, r, ri };
}
// 隨機合法編組（「D … |」那一行的格式）
function randomDeckLine(ctx, opts, r, ri) {
  const opts2 = ctx.options, used = new Set(), slots = [null, null, null, null, null], pos = [0, 1, 2, 3, 4].sort(() => r() - 0.5);
  for (let k = 0; k < ctx.filled; k++) {
    let o = -1; for (let t = 0; t < 100; t++) { const c = ri(0, opts2.length - 1); if (!used.has(opts2[c].key)) { o = c; break; } }
    if (o < 0) break; used.add(opts2[o].key);
    const card = opts2[o].card, free = card.auto ? Math.max(0, Math.min(3, card.slots | 0) - (card.traits || []).length) : 0;
    const bases = new Set((card.traits || []).map(D.traitBase)), tr = [-1, -1, -1];
    for (let j = 0; j < free; j++) { const t = ri(-1, ctx.haveNames.length - 1); if (t < 0) continue; const b = D.traitBase(ctx.haveNames[t]); if (!opts.auto.dup && bases.has(b)) continue; bases.add(b); tr[j] = t; }
    const f = card.auto && card.flex ? card.flex : null;
    slots[pos[k]] = [o, tr[0], tr[1], tr[2], f ? ri(0, f.rl) : card.rl | 0, f ? ri(0, f.rr) : card.rr | 0];
  }
  return slots.map((x) => (x ? x.join(',') : '-1,-1,-1,-1,0,0')).join(';');
}
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

console.log('原生編組搜尋 vs JS（' + EXE + '）');
let nDecks = 0, gpuSeen = 0; const bad = [];
let searchDecks = 0, searchBad = 0, engines = new Set(), exact = 0, refused = [], ignoredSeen = 0;
const kindsSeen = new Set();
for (let s = 1; s <= 40; s++) {
  const { pool, opp, opts, r, ri } = makeCase(s);
  const inp = D.nativeInput(pool, opp, opts);
  if (!inp.ok) { refused.push(s + '：' + (inp.reason || '沒有要自動配的卡')); continue; }
  for (const o of opp) for (const t of o.traits) { const sk = D.normSkill(t, catalog); if (sk) sk.effects.forEach((e) => kindsSeen.add(e.target + ':' + e.kind + (e.times > 1 ? '×n' : ''))); }
  const inFile = path.join(tmp, 'in' + s + '.txt'), dkFile = path.join(tmp, 'dk' + s + '.txt');
  fs.writeFileSync(inFile, inp.text);
  const lines = []; for (let i = 0; i < 60; i++) lines.push(randomDeckLine(inp.ctx, opts, r, ri));
  fs.writeFileSync(dkFile, lines.join('\n') + '\n');
  const res = cp.spawnSync(EXE, [inFile, 'eval', dkFile], { encoding: 'utf8' });
  if (res.status !== 0) { bad.push('種子 ' + s + ' eval 失敗：' + res.stderr); continue; }
  const outC = res.stdout.split('\n').filter((l) => l.startsWith('C ')), outG = res.stdout.split('\n').filter((l) => l.startsWith('G '));
  if (outG.length) gpuSeen++;
  lines.forEach((l, i) => {
    const st = D.nativeDecode(pool, opp, opts, inp.ctx, 'D 0 0 0 | ' + l);
    if (!st) { bad.push('種子 ' + s + ' 解不回來：' + l); return; }
    const sim = D.simulate(st.map((e) => (e ? e.pick : null)), opp, Object.assign({}, opts, { detail: false }));
    const k = D.rankOf(sim, opts); nDecks++; if (sim.ignored) ignoredSeen++;
    for (const [tag, out] of [['CPU', outC[i]], ['GPU', outG[i]]]) {
      if (!out) continue;
      const v = out.split(' ').slice(1).map(Number); // 級別 主要 次要 剩血 扣血 總防 對手總防
      if (v[0] === k[0] && v[1] === k[1] && v[2] === k[2] && v[3] === sim.hp && v[4] === sim.lost) exact++;
      if (v[0] !== k[0] || !close(v[1], k[1]) || !close(v[2], k[2]) || !close(v[3], sim.hp) || !close(v[4], sim.lost) || !close(v[5], sim.baseDef) || !close(v[6], sim.foeBaseDef))
        bad.push(tag + ' 種子 ' + s + ' 第 ' + i + ' 組：原生 ' + v.join(',') + ' ／ JS ' + [k[0], k[1], k[2], sim.hp, sim.lost, sim.baseDef, sim.foeBaseDef].join(','));
    }
  });
  // 搜尋（短時間）：CPU 與自動（有 GPU 就用 GPU）
  for (const mode of ['cpu', 'auto']) {
    const sr = cp.spawnSync(EXE, [inFile, '300', mode, '4', String(s), '8'], { encoding: 'utf8' });
    if (sr.status !== 0) { searchBad++; continue; }
    const e = /^E (\w+)/m.exec(sr.stdout); if (e) engines.add(e[1]);
    for (const l of sr.stdout.split('\n').filter((x) => x.startsWith('D '))) { searchDecks++; if (!D.nativeDecode(pool, opp, opts, inp.ctx, l)) searchBad++; }
  }
}
console.log('   比對 ' + nDecks + ' 組（GPU 也比了 ' + gpuSeen + ' 題；逐位相同 ' + exact + ' 筆）；搜尋回傳 ' + searchDecks + ' 組，引擎：' + [...engines].join('、'));
console.log('   對手用到的效果：' + [...kindsSeen].sort().join(' '));
if (refused.length) console.log('   沒用原生的題目：' + refused.join('；'));
check('對照題目涵蓋新效果（自身防禦下降、多次傷害、暴擊、歸零、回復），而且 JS 這邊沒有算不了的技能', () => {
  for (const k of ['self:defDown', 'foe:damage×n', 'self:critUp', 'foe:zeroAtkUnless', 'self:heal', 'self:atkUp', 'foe:atkDown', 'foe:defDown']) assert.ok(kindsSeen.has(k), '沒涵蓋 ' + k);
  assert.strictEqual(ignoredSeen, 0);
});
check('有模擬不了的技能：nativeInput 拒絕並說明原因（對手的、卡池指定的都算）', () => {
  const { pool, opp, opts } = makeCase(3);
  const o2 = opp.map((o) => Object.assign({}, o, { traits: o.traits.slice() })); o2[1].traits.push({ trigger: 'phaseStart', effect: 'atkUp', value: 50 });
  const a = D.nativeInput(pool, o2, opts); assert.strictEqual(a.ok, false); assert.ok(/模擬不了/.test(a.reason), a.reason);
  const p2 = pool.map((c) => Object.assign({}, c, { traits: (c.traits || []).slice() })); p2[0].traits = ['明銳對焦'];
  const b = D.nativeInput(p2, opp, opts); assert.strictEqual(b.ok, false); assert.ok(/明銳對焦/.test(b.reason), b.reason);
  const c = D.nativeInput(pool, opp.map((o) => Object.assign({}, o, { traits: ['沒有這個技能'] })), opts); assert.strictEqual(c.ok, false);
});
check('只算不找：原生（CPU' + (gpuSeen ? '、GPU' : '') + '）的名次、剩血、扣血、總防和 JS 逐組一致', () => { assert.ok(nDecks > 1000, '比對太少：' + nDecks); assert.deepStrictEqual(bad.slice(0, 5), []); });
check('搜尋回傳的編組都合法（JS 解得回來：同一配方一張、不裝同名特性、範圍在上限內）', () => { assert.ok(searchDecks > 100, '太少：' + searchDecks); assert.strictEqual(searchBad, 0); });
fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
process.exit(fail ? 1 : 0);
