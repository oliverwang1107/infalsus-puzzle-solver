'use strict';
/*
 * 戰鬥模擬改成「技能＝時機＋一串效果」、照事件順序算之後，和改版前（1bd5dd6 的 src/deck.js）逐項比。
 * 唯一刻意不同的規則：攻擊技能的基數是整隊目前總攻（舊版用單卡的攻，實戰結算證明是錯的），所以參考版先套同一條修正再比。
 *   - 大量隨機編組（全部 50 個內建特性、舊格式自訂 11 時機 × 10 效果、加算／乘算、NEAR／BREAK、難度、每色加成），所有數值完全相同（===）；
 *   - 模擬得了的自訂組合剛好是舊版有算的那 46 種；其餘 64 種（舊版默默當作沒有）現在會被標出來（ignored、skillProblems）。
 *   node test/deck_sim_compat.test.js [舊版 commit，預設 1bd5dd6]
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');
const REF = process.argv[2] || '1bd5dd6';
let oldSrc = cp.execSync('git show ' + REF + ':src/deck.js', { cwd: path.join(__dirname, '..'), encoding: 'utf8', maxBuffer: 1 << 26 });
for (const [was, now] of [['myCard[x.i] * myAtkMod * t.value', 'atkNow * t.value'], ['foeCard[x.i] * foeAtkMod * t.value', 'fAtkNow * t.value']]) {
  assert.strictEqual(oldSrc.split(was).length, 2, '參考版找不到要修正的那一行：' + was);
  oldSrc = oldSrc.replace(was, now);
}
const oldFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'deck-old-')), 'deck_old.js');
fs.writeFileSync(oldFile, oldSrc);
const OLD = require(oldFile);
let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } }
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t;
const NAMES = TRAITS.traits.map((t) => t.name);
const TRIGS = Object.keys(TRAITS.triggers);
const EFFS = ['damagePctAtk', 'healPctMaxHp', 'foeAtkDefDown', 'foeDefDown', 'foeAtkDown', 'atkDefUp', 'atkUp', 'defUp', 'critUp', 'foeAtkZeroUnless'];
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }

console.log('戰鬥模擬：新結構 vs 改版前（' + REF + '）');
const FIELDS = ['baseAtk', 'baseDef', 'foeBaseAtk', 'foeBaseDef', 'advCount', 'colorKinds', 'dealt', 'dealtPct', 'taken', 'healed', 'hp', 'hpPct', 'minHp', 'foeHp', 'lost', 'lostPct'];
const PH = ['atk', 'def', 'foeAtk', 'foeDef', 'dealt', 'taken', 'heal', 'hp', 'foeHp'];
let n = 0, withCustom = 0, ignoredSeen = 0; const diffs = [];
const r = rng(20261126), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
const custom = () => { const t = { trigger: TRIGS[ri(0, TRIGS.length - 1)], effect: EFFS[ri(0, EFFS.length - 1)], value: ri(1, 300) }; if (t.effect === 'foeAtkZeroUnless') t.color = ri(-1, 4); return t; };
for (let k = 0; k < 20000; k++) {
  const traitsOf = (max) => { const out = []; for (let j = 0; j < ri(0, max); j++) out.push(r() < 0.75 ? NAMES[ri(0, NAMES.length - 1)] : custom()); return out; };
  const picks = [0, 1, 2, 3, 4].map(() => (r() < 0.15 ? null : { card: { atk: ri(0, 90) * 500, def: ri(0, 90) * 500, rl: ri(0, 4), rr: ri(0, 4), traits: traitsOf(3) }, color: ri(-1, 4) }));
  const opp = [0, 1, 2, 3, 4].map(() => ({ color: ri(-1, 4), atk: r() < 0.1 ? '' : ri(0, 900) * 50, def: r() < 0.1 ? '' : ri(0, 900) * 80, rl: ri(0, 3), rr: ri(0, 3), traits: traitsOf(4) }));
  const opts = { level: ri(0, 12), colorPct: r() < 0.7 ? 5 : ri(0, 12), near: r() < 0.5 ? 0 : ri(0, 40), brk: r() < 0.5 ? 0 : ri(0, 30), stack: r() < 0.6 ? 'add' : 'mul', catalog, detail: true };
  const a = OLD.simulate(picks, opp, opts), b = D.simulate(picks, opp, opts);
  n++; if (b.ignored) ignoredSeen++;
  if ([...picks.map((p) => (p ? p.card.traits : [])), ...opp.map((o) => o.traits)].some((l) => l.some((t) => typeof t !== 'string'))) withCustom++;
  for (const f of FIELDS) if (a[f] !== b[f] && !(Number.isNaN(a[f]) && Number.isNaN(b[f]))) { diffs.push('#' + k + ' ' + f + '：舊 ' + a[f] + ' 新 ' + b[f]); break; }
  for (let p = 0; p < 5; p++) for (const f of PH) if (a.phases[p][f] !== b.phases[p][f]) { diffs.push('#' + k + ' 階段 ' + (p + 1) + ' ' + f + '：舊 ' + a.phases[p][f] + ' 新 ' + b.phases[p][f]); p = 5; break; }
  if (diffs.length > 5) break;
}
console.log('   ' + n + ' 組（含自訂特性 ' + withCustom + ' 組；其中有模擬不了的效果被標出來的 ' + ignoredSeen + ' 組）');
check('所有數值和改版前完全相同（每個階段也是）', () => { assert.ok(n >= 20000); assert.deepStrictEqual(diffs, []); });

check('自訂 11 時機 × 10 效果：模擬得了的剛好是舊版有算的 46 種；其餘 64 種標成算不了（對手方）', () => {
  const DUR = { inPhase: 1, outPhase: 1, inRange: 1, outRange: 1 };
  let ok = 0, flagged = 0; const wrong = [];
  for (const trigger of TRIGS) for (const effect of EFFS) {
    const t = { trigger, effect, value: 50, color: 0 };
    const oldComputes = DUR[trigger] ? ['atkUp', 'defUp', 'atkDefUp', 'foeAtkDefDown', 'foeDefDown', 'foeAtkDown', 'critUp', 'foeAtkZeroUnless'].includes(effect) : ['damagePctAtk', 'healPctMaxHp'].includes(effect);
    const probs = D.skillProblems([t], catalog, 'foe');
    if (oldComputes) ok++; else flagged++;
    if (oldComputes === probs.length > 0) wrong.push(trigger + '×' + effect + (probs[0] ? '：' + probs[0].problem : ''));
  }
  assert.deepStrictEqual(wrong, []); assert.strictEqual(ok, 46); assert.strictEqual(flagged, 64);
});
check('內建 50 個特性全部模擬得了（我方、對手方都是）', () => {
  assert.deepStrictEqual(D.skillProblems(NAMES, catalog, 'me'), []);
  assert.deepStrictEqual(D.skillProblems(NAMES, catalog, 'foe'), []);
});
check('查不到的名稱、我方的暴擊、不認得的效果：都標成算不了，simulate 的 ignored 也會算到', () => {
  assert.strictEqual(D.skillProblems(['沒有這個技能'], catalog, 'foe').length, 1);
  assert.strictEqual(D.skillProblems([{ trigger: 'inPhase', effect: 'critUp', value: 100 }], catalog, 'me').length, 1);
  assert.strictEqual(D.skillProblems([{ trigger: 'inPhase', effect: 'teleport', value: 1 }], catalog, 'foe').length, 1);
  const one = (traits) => D.simulate([{ card: { atk: 1000, def: 1000, traits }, color: 0 }, null, null, null, null], [{}, {}, {}, {}, {}], { catalog }).ignored;
  assert.strictEqual(one(['沒有這個技能']), 1);
  assert.strictEqual(one([{ trigger: 'phaseStart', effect: 'atkUp', value: 50 }]), 1);
  assert.strictEqual(one(['集中強化 III']), 0);
});
fs.rmSync(path.dirname(oldFile), { recursive: true, force: true });
console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
process.exit(fail ? 1 : 0);
