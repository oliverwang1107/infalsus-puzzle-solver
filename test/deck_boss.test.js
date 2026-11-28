'use strict';
// 戰鬥模擬的新結構：截圖數字、破損不能回血、Boss 技能（data/boss_traits.json）、舊格式相容、模擬不了的要標出來
const assert = require('assert');
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');
const BOSS = require('../data/boss_traits.json').traits;
let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } }
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, (msg || '') + ' ' + a + ' ≠ ' + b);
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t; for (const t of BOSS) catalog[t.name] = t;
const R = 0, Y = 1, G = 2, B = 3, P = 4;
const card = (o) => Object.assign({ atk: 1000, def: 1000, rl: 0, rr: 0, traits: [] }, o);
const pick = (c, color) => ({ card: card(c), color });
const empty5 = () => [0, 1, 2, 3, 4].map(() => ({ color: -1, atk: 0, def: 0, rl: 0, rr: 0, traits: [] }));

console.log('戰鬥模擬：新結構與 Boss 技能');

check('截圖數字（EVO 6、每色 5%）：對手 綠紫黃紅藍 各 9700／68700 → 總攻 50,925、總防 360,675；我方 → 326,526／283,264', () => {
  const opp = [G, P, Y, R, B].map((color) => ({ color, atk: 9700, def: 68700, rl: 0, rr: 0, traits: [] }));
  const mine = [[Y, 47060, 26354], [B, 31230, 22045], [P, 88690, 103786], [R, 28235, 14605], [R, 39315, 29955]].map(([c, a, d]) => pick({ atk: a, def: d }, c));
  const r = D.simulate(mine, opp, { level: 6, colorPct: 5, catalog });
  assert.strictEqual(r.foeBaseAtk, 50925); assert.strictEqual(r.foeBaseDef, 360675);
  near(r.baseAtk, 326526, 1); near(r.baseDef, 283264, 1);
  assert.strictEqual(r.ignored, 0);
});

check('破損（HP ≤ 0）就不能回血：我方、對手都一樣；同一瞬間先算傷害再回血', () => {
  // 我方：第 1 階段被打到 ≤ 0，階段結束的回血無效
  const foe = empty5(); foe[0] = { color: -1, atk: 1e7, def: 100, rl: 0, rr: 0, traits: [] };
  const me = [pick({ atk: 100, def: 100, traits: ['終幕回復 III'] }, R), null, null, null, null];
  const r = D.simulate(me, foe, { catalog, detail: true });
  assert.ok(r.phases[0].hp <= 0); assert.strictEqual(r.healed, 0); assert.strictEqual(r.phases[0].heal, 0);
  // 對照：沒被打倒時會回
  const foe2 = empty5(); foe2[0] = { color: -1, atk: 300, def: 100, rl: 0, rr: 0, traits: [] };
  assert.ok(D.simulate(me, foe2, { catalog }).healed > 0);
  // 對手：被打到 ≤ 0 後它的回血無效（foeHp 不會回升）
  const foe3 = empty5(); foe3[0] = { color: -1, atk: 100, def: 100, rl: 0, rr: 0, traits: ['終幕回復 III'] };
  const big = [pick({ atk: 1e7, def: 1e6 }, R), null, null, null, null];
  const r3 = D.simulate(big, foe3, { catalog, detail: true });
  assert.ok(r3.phases[0].foeHp <= 0); assert.ok(r3.phases[4].foeHp <= r3.phases[0].foeHp);
  // 同一瞬間：開始時的傷害把我打到 ≤ 0，同一刻的回血不救（先傷害、後回血；這是假設）
  const foe4 = empty5(); foe4[0] = { color: -1, atk: 1e7, def: 100, rl: 0, rr: 0, traits: ['開幕攻擊 III'] };
  const me4 = [pick({ atk: 100, def: 100, traits: ['開幕回復 III'] }, R), null, null, null, null];
  const r4 = D.simulate(me4, foe4, { catalog, detail: true });
  assert.strictEqual(r4.phases[0].heal, 0);
});

check('三重終幕爆發：資料上是 66% × 3 次，現在的規則下和一次 198% 結果相同', () => {
  const s = D.normSkill('三重終幕爆發', catalog);
  assert.strictEqual(s.trigger, 'phaseEnd'); assert.strictEqual(s.effects[0].times, 3); assert.strictEqual(s.effects[0].value, 66);
  const foeA = empty5(); foeA[2] = { color: G, atk: 9700, def: 68700, rl: 0, rr: 0, traits: ['三重終幕爆發'] };
  const foeB = empty5(); foeB[2] = { color: G, atk: 9700, def: 68700, rl: 0, rr: 0, traits: [{ trigger: 'phaseEnd', effect: 'damagePctAtk', value: 198 }] };
  const me = [pick({ atk: 5000, def: 50000 }, R), pick({ atk: 5000, def: 50000 }, Y), pick({ atk: 5000, def: 50000 }, B), null, null];
  const a = D.simulate(me, foeA, { catalog }), b = D.simulate(me, foeB, { catalog });
  near(a.taken, b.taken, 1e-6); near(a.hp, b.hp, 1e-6); assert.ok(a.taken > D.simulate(me, empty5().map((o, i) => (i === 2 ? Object.assign({}, foeA[2], { traits: [] }) : o)), { catalog }).taken);
});

check('飛揚跋扈：那一階段對手總攻 ×4（+300%）、自身防禦 ÷2（我打它的傷害 ×2）', () => {
  const base = empty5(); base[1] = { color: G, atk: 9700, def: 68700, rl: 0, rr: 0, traits: [] };
  const boss = empty5(); boss[1] = Object.assign({}, base[1], { traits: ['飛揚跋扈'] });
  const me = [pick({ atk: 50000, def: 50000 }, R), pick({ atk: 50000, def: 50000 }, Y), null, null, null];
  const a = D.simulate(me, base, { catalog, detail: true }), b = D.simulate(me, boss, { catalog, detail: true });
  near(b.phases[1].foeAtk, a.phases[1].foeAtk * 4, 1e-6); near(b.phases[1].foeDef, a.phases[1].foeDef / 2, 1e-6);
  near(b.phases[1].dealt, a.phases[1].dealt * 2, 1e-6); near(b.phases[1].taken, a.phases[1].taken * 4, 1e-6);
  near(b.phases[0].foeAtk, a.phases[0].foeAtk, 1e-9, '別的階段不受影響');
});

check('明銳對焦：只影響你打出 BREAK 時受到的傷害（BREAK 那份 ×4）；沒有 BREAK 就沒差', () => {
  const base = empty5(); base[0] = { color: G, atk: 9700, def: 68700, rl: 0, rr: 0, traits: [] };
  const boss = empty5(); boss[0] = Object.assign({}, base[0], { traits: ['明銳對焦'] });
  const me = [pick({ atk: 50000, def: 50000 }, R), null, null, null, null];
  const a0 = D.simulate(me, base, { catalog, detail: true }), b0 = D.simulate(me, boss, { catalog, detail: true });
  near(b0.taken, a0.taken, 1e-9, 'brk 0 時一樣');
  const a = D.simulate(me, base, { catalog, detail: true, brk: 10 }), b = D.simulate(me, boss, { catalog, detail: true, brk: 10 });
  // 第 1 階段：一般受傷 = 對手攻 × (1 − 0.1 + 5 × 0.1 × 暴擊)；暴擊 1 → 1.4、暴擊 4 → 2.9
  near(b.phases[0].taken / a.phases[0].taken, 2.9 / 1.4, 1e-9);
  near(b.phases[1].taken, a.phases[1].taken, 1e-9, '別的階段不受影響');
});

check('範圍色彩隔離：紅色：範圍內、我方那一格不是紅色就總攻歸零；範圍外、或是紅卡都不受影響', () => {
  const boss = empty5(); boss[2] = { color: G, atk: 9700, def: 68700, rl: 1, rr: 0, traits: ['範圍色彩隔離：紅色'] }; // 範圍＝第 2～3 階段
  const me = [pick({ atk: 50000, def: 50000 }, Y), pick({ atk: 50000, def: 50000 }, B), pick({ atk: 50000, def: 50000 }, R), pick({ atk: 50000, def: 50000 }, Y), null];
  const r = D.simulate(me, boss, { catalog, detail: true });
  assert.ok(r.phases[0].atk > 0, '第 1 階段在範圍外');
  assert.strictEqual(r.phases[1].atk, 0, '第 2 階段是藍卡 → 歸零');
  assert.ok(r.phases[2].atk > 0, '第 3 階段是紅卡 → 不受影響');
  assert.ok(r.phases[3].atk > 0, '第 4 階段在範圍外');
  assert.strictEqual(r.ignored, 0);
});

check('Boss 技能只有對手能用：放到我方的卡上，明銳對焦（我方暴擊）會被標成算不了', () => {
  assert.deepStrictEqual(D.skillProblems(BOSS.map((b) => b.name), catalog, 'foe'), []);
  const p = D.skillProblems(['明銳對焦'], catalog, 'me'); assert.strictEqual(p.length, 1);
  const r = D.simulate([pick({ traits: ['明銳對焦'] }, R), null, null, null, null], empty5(), { catalog });
  assert.strictEqual(r.ignored, 1);
});

check('舊格式照樣讀：特性名稱、自訂 { trigger, effect, value, color }；新格式 { trigger, effects }；和同效果的舊寫法結果一樣', () => {
  const me = [pick({ atk: 40000, def: 40000, traits: ['集中強化 III'] }, R), pick({ atk: 30000, def: 30000 }, Y), null, null, null];
  const oldF = empty5(); oldF[0] = { color: G, atk: 9000, def: 30000, rl: 1, rr: 1, traits: [{ trigger: 'inRange', effect: 'foeAtkDefDown', value: 50 }] };
  const newF = empty5(); newF[0] = Object.assign({}, oldF[0], { traits: [{ trigger: 'inRange', effects: [{ target: 'foe', kind: 'atkDown', value: 50 }, { target: 'foe', kind: 'defDown', value: 50 }] }] });
  const a = D.simulate(me, oldF, { catalog }), b = D.simulate(me, newF, { catalog });
  for (const f of ['dealt', 'taken', 'hp', 'lost']) assert.strictEqual(a[f], b[f], f);
});

/* 實戰結算（2026-11-27 使用者截圖，EVO 6，結果 FAILED）。我方卡的個別攻防畫面上沒有，只有總值：
   第 1 階段起始 攻 966,874（當時加攻 ×3.13）、HP 154,930.50；技能效果和範圍用當時存的編組。 */
check('實戰結算對得上：階段起始值、音符下限、雙方特性傷害、回復量，而且我方撐不住', () => {
  const baseAtk = 966874 / 3.13, baseDef = 154930.5, K = 1.2 * 1.06; // 4 種顏色、EVO 6
  const colors = [B, G, P, R, R], adv = [1, 1.25, 1.25, 1, 1];
  const rest = 1000 * adv.reduce((a, m, i) => a + (i ? m : 0), 0);
  const stat = (total, i) => (i ? 1000 : total / K - rest); // 只有總值有意義：其他四格各 1,000，第 1 格補足
  const team = [
    [2, 4, ['範圍內在削弱', '餘波回復 III', '範圍集中強化 III']], [3, 3, ['範圍內在削弱', '範圍內在增強 III', '範圍內在眩惑']],
    [0, 0, ['開幕攻擊 III']], [3, 1, ['範圍內在削弱', '迴響回復 III', '範圍集中強化 III']], [4, 3, ['範圍集中強化 III', '範圍內在增強 III', '範圍內在削弱']],
  ];
  const me = team.map(([rl, rr, traits], i) => pick({ atk: stat(baseAtk, i), def: stat(baseDef, i), rl, rr, traits }, colors[i]));
  const foe = [
    [G, 0, 0, ['精神強化 III', '外圍增強 III', '終幕回復 III']], [P, 0, 0, ['精神強化 III', '三重終幕爆發', '開幕回復 III']],
    [Y, 1, 2, ['週期回復 III', '範圍內在增強 III', { trigger: 'inRange', effect: 'foeAtkDefDown', value: 27 }]],
    [R, 0, 1, ['範圍色彩隔離：紅色', '明銳對焦']], [B, 0, 0, ['飛揚跋扈', '內在削弱', '極限攻擊 III']],
  ].map(([color, rl, rr, traits]) => ({ color, atk: 9700, def: 68700, rl, rr, traits }));
  const opts = { level: 6, colorPct: 5, brk: 0, near: 0, catalog, detail: true };
  const r = D.simulate(me, foe, opts);
  assert.strictEqual(r.ignored, 0);
  near(r.baseDef, baseDef, 0.01); assert.strictEqual(r.foeBaseDef, 360675);
  const p1 = r.phases[0];
  near(p1.atk, 966874, 1); near(p1.def, 238593, 1); near(p1.foeAtk, 33284, 1); near(p1.foeDef, 231202, 1);
  near(p1.taken, 4322.64, 0.05, '第 1 階段對手音符傷害');
  near(r.healed, 53590.55, 0.5, '我方回復量（第 1 階段回到滿、第 2～4 階段各 10.6%、最後一次因為先死了沒回到）');
  // 拿掉雙方的攻擊技能，差額就是特性傷害
  const noAtk = (traits) => traits.filter((t) => !['開幕攻擊 III', '三重終幕爆發', '極限攻擊 III'].includes(t));
  const quiet = D.simulate(me.map((x) => ({ color: x.color, card: Object.assign({}, x.card, { traits: noAtk(x.card.traits) }) })), foe.map((o) => Object.assign({}, o, { traits: noAtk(o.traits) })), opts);
  near(r.dealt - quiet.dealt, 555924.1, 1, '我方特性傷害');
  near(r.taken - quiet.taken, 148031.3, 1, '對手特性傷害');
  near(quiet.taken, 70816.91, 0.5, '對手音符傷害下限（沒有 BREAK）');
  // 我方音符「上限」2,920,267 含暴擊；各階段都是沒暴擊值的同一個倍數（這張譜 1345／745）
  near(quiet.dealt, 2920267 * 745 / 1345, 5, '我方音符傷害（不含暴擊）');
  assert.ok(r.hp < 0, '實戰結果是 FAILED：' + r.hp);
});

/* 保險參數：對手傷害多算、最保險排名、戰鬥中最低血量下限 */
check('保險參數：對手傷害多算只放大對手打我的；最保險先比戰鬥中最低血量；有下限時不到的排最後', () => {
  const foe = empty5();
  foe[1] = { color: G, atk: 20000, def: 40000, rl: 0, rr: 0, traits: ['終幕攻擊 III'] };
  const me = [pick({ atk: 30000, def: 60000, traits: ['開幕攻擊 III'] }, R), pick({ atk: 30000, def: 60000 }, Y), null, null, null];
  const a = D.simulate(me, foe, { catalog, detail: true, brk: 5 }), b = D.simulate(me, foe, { catalog, detail: true, brk: 5, foeExtra: 20 });
  near(b.taken, a.taken * 1.2, 1e-6); near(b.dealt, a.dealt, 1e-9);
  for (let p = 0; p < 5; p++) near(b.phases[p].taken, a.phases[p].taken * 1.2, 1e-6);
  near(a.lowPct, a.minHp / a.baseDef * 100, 1e-9);
  // 兩場假結果：甲結束血比較多、乙中途沒掉那麼低
  const A = { hp: 100, hpPct: 100, minHp: 20, lowPct: 20, lost: 500, lostPct: 120 }, B2 = { hp: 90, hpPct: 90, minHp: 70, lowPct: 70, lost: 300, lostPct: 110 };
  const better = (x, y, o) => { const p = D.rankOf(x, o), q = D.rankOf(y, o); for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return p[i] > q[i]; return false; };
  assert.ok(better(A, B2, { priority: 'hp' }), '保血：看結束剩血');
  assert.ok(better(B2, A, { priority: 'safe' }), '最保險：看中途最低');
  assert.ok(better(B2, A, { priority: 'hp', minLow: 50 }) && D.rankOf(A, { priority: 'hp', minLow: 50 })[0] === 0, '下限 50%：甲中途只剩 20%，排最後');
  assert.ok(D.rankOf(A, { priority: 'dmg', minLow: 15 })[0] === 1);
});

check('保險參數：自動配的搜尋在「最保險」下不會挑到中途血更低的組合；瘦身不降低最低血量', () => {
  const foe = empty5(); foe[2] = { color: G, atk: 9000, def: 20000, rl: 2, rr: 2, traits: ['終幕攻擊 III', '週期攻擊 III'] };
  const pool = ['甲', '乙', '丙', '丁', '戊', '己'].map((n, i) => ({ id: n, name: n, recipe: n, colors: [i % 5], atk: 30000 - i * 3000, def: 12000 + i * 5000, rl: 0, rr: 0, traits: [], on: true, auto: true, slots: 2, flex: { rl: 2, rr: 2 } }));
  const have = ['集中強化 III', '精神強化 III', '終幕回復 III', '迴響回復 III', '範圍內在眩惑', '開幕攻擊 III'];
  const run = (priority) => D.optimize(pool, foe, { catalog, level: 6, brk: 5, priority, auto: { traits: have, timeMs: 1200, starts: 60 } }).best;
  const hp = run('hp'), safe = run('safe');
  assert.ok(safe.hp > 0 && safe.lostPct >= 100, '打得贏');
  assert.ok(safe.lowPct >= hp.lowPct - 0.05, '最保險的最低點 ' + safe.lowPct + ' 不該比保血的 ' + hp.lowPct + ' 低');
});

console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
process.exit(fail ? 1 : 0);
