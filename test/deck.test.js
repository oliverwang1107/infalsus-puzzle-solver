'use strict';
const assert = require('assert');
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');

let pass = 0, fail = 0;
function check(name, fn) { try { fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e.message); } }
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, (msg || '') + ' ' + a + ' ≠ ' + b);

const R = 0, Y = 1, G = 2, B = 3, P = 4;
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t;
const none = () => [0, 1, 2, 3, 4].map(() => ({ color: -1, atk: 0, def: 0 }));
const foeOf = (list) => [0, 1, 2, 3, 4].map((i) => Object.assign({ color: -1, atk: 0, def: 0 }, list[i] || {}));
const card = (o) => Object.assign({ id: 1, name: 'c', colors: [R], atk: 1000, def: 1000, rl: 0, rr: 0, traits: [] }, o);
const one = (c, pos, color) => { const p = [null, null, null, null, null]; p[pos || 0] = { card: c, color: color === undefined ? c.colors[0] : color }; return p; };

console.log('編組推薦（戰鬥模擬）');

check('特性清單 50 個，模擬器認得每一種觸發與效果', () => {
  assert.strictEqual(TRAITS.traits.length, 50);
  const trig = new Set(['phaseStart', 'phaseEnd', 'phaseStartOrEnd', 'inPhase', 'outPhase', 'rangeEnter', 'rangeExit', 'rangePhaseStart', 'rangePhaseEnd', 'inRange', 'outRange']);
  const eff = new Set(['damagePctAtk', 'healPctMaxHp', 'foeAtkDefDown', 'foeDefDown', 'foeAtkDown', 'atkDefUp', 'atkUp', 'defUp']);
  for (const t of TRAITS.traits) { assert.ok(trig.has(t.trigger), t.name); assert.ok(eff.has(t.effect), t.name); assert.ok(t.value > 0, t.name); }
});

check('克制循環 紅→綠→紫→黃→藍→紅，單向', () => {
  const order = [R, G, P, Y, B];
  order.forEach((c, i) => { const n = order[(i + 1) % 5]; assert.ok(D.advantage(c, n)); assert.ok(!D.advantage(n, c)); });
});

check('截圖驗算（編組畫面）：總攻 343,393、總防 322,234；色彩加成＝4 種顏色 ×1.20', () => {
  const opp = foeOf([{ color: R, atk: 18500, def: 5400 }, { color: R, atk: 14200, def: 2700 }, { color: G, atk: 4100, def: 21700 }, { color: B, atk: 2900, def: 38100 }, { color: G, atk: 300, def: 500 }]);
  const mine = [[P, 88690, 103786], [B, 26409, 44967], [R, 28235, 14605], [Y, 47060, 26354], [R, 39315, 29955]];
  const r = D.simulate(mine.map(([c, a, d]) => ({ card: card({ colors: [c], atk: a, def: d }), color: c })), opp, { level: 8 });
  near(r.baseAtk, 343393, 1); near(r.baseDef, 322234, 1); assert.strictEqual(r.colorKinds, 4);
  assert.strictEqual(r.foeBaseAtk, 40000); assert.strictEqual(r.foeBaseDef, 68400);
});

// 三張戰鬥截圖的對手是同一組：只有第 3 格一張黃卡 900／500，其他空格
const shotFoe = () => foeOf([{}, {}, { color: Y, atk: 900, def: 500 }]);

check('戰鬥截圖 1：一張紅卡＋精神強化 II → 總攻 6,376、總防 1,427 → 加成後 2,569', () => {
  const c = card({ atk: 5439, def: 907, traits: ['精神強化 II'] });
  const r = D.simulate(one(c, 0), shotFoe(), { level: 4, catalog, detail: true });
  assert.strictEqual(r.foeBaseAtk, 1300); assert.strictEqual(r.foeBaseDef, 900);
  near(r.baseAtk, 6376, 1); near(r.baseDef, 1427.24, 0.01); near(r.phases[0].def, 2569, 1); near(r.phases[1].def, 1427.24, 0.01);
});

check('戰鬥截圖 3：內在壓迫 → 對手 900／1300 顯示 600／867，只在那張卡的階段', () => {
  const r = D.simulate(one(card({ traits: ['內在壓迫'] }), 0), shotFoe(), { catalog, detail: true });
  near(r.phases[0].foeDef, 600, 0.01); near(r.phases[0].foeAtk, 866.67, 0.01);
  near(r.phases[1].foeDef, 900, 0.01); near(r.phases[1].foeAtk, 1300, 0.01);
});

check('戰鬥截圖 2（整場對上）：第 3 格藍卡（左範圍 2）→ 對手被黃剋到 1025／1525；第 1 階段我攻 52,846、防 24,510，對手防 670、攻 1,525', () => {
  const c = card({ colors: [B], atk: 31230, def: 22045, rl: 2, traits: ['範圍集中強化 III', '範圍內在削弱'] });
  const r = D.simulate(one(c, 2), shotFoe(), { level: 4, catalog, detail: true });
  assert.strictEqual(r.foeBaseDef, 1025); assert.strictEqual(r.foeBaseAtk, 1525);
  const ph = r.phases[0];
  near(ph.atk, 52846, 1); near(ph.def, 24510, 1); near(ph.foeDef, 670, 1); near(ph.foeAtk, 1525, 0.01);
});

check('兩邊對稱：把雙方對調，我打出的傷害＝對調後我受到的傷害、我剩的血＝對調後對手剩的血（全 EXACT、不算難度和色彩加成）', () => {
  let s2 = 7; const rr2 = (n) => { s2 = (s2 * 1103515245 + 12345) & 0x7fffffff; return s2 % n; };
  const all = Object.keys(catalog);
  const side = () => [0, 1, 2, 3, 4].map(() => {
    const traits = []; for (let k = rr2(4); k > 0; k--) traits.push(all[rr2(all.length)]);
    if (rr2(8) === 0) traits.push({ trigger: 'inRange', effect: 'foeAtkZeroUnless', value: 1, color: rr2(5) });
    return { color: rr2(5), atk: 100 + rr2(900), def: 100 + rr2(900), rl: rr2(4), rr: rr2(4), traits };
  });
  const picks = (a) => a.map((c) => ({ card: Object.assign({ colors: [c.color] }, c), color: c.color }));
  for (let t = 0; t < 300; t++) {
    const a = side(), b = side(), opts = { level: 0, colorPct: 0, catalog, stack: t % 2 ? 'mul' : 'add' };
    const x = D.simulate(picks(a), b, opts), y = D.simulate(picks(b), a, opts);
    near(x.baseAtk, y.foeBaseAtk, 1e-6); near(x.dealt, y.taken, 1e-6, '第 ' + t + ' 題'); near(x.taken, y.dealt, 1e-6);
    near(x.hp, y.foeHp, 1e-6, '第 ' + t + ' 題血量'); near(x.foeHp, y.hp, 1e-6);
  }
});

check('戰鬥截圖 2＋3：削防讓傷害 ×(1＋X)——兩張反推的音符數都落在約 573', () => {
  // 每音符傷害＝階段傷害 ÷（音符數／5）。用 573 個音符回推飄字，應該是 141 和 49
  const per = (atk, pctDown) => {
    const c = card({ atk: 100, def: 100, traits: [{ trigger: 'inPhase', effect: 'foeDefDown', value: pctDown }] });
    const r = D.simulate(one(c, 0), foeOf([{ def: 900 }]), { colorPct: 0, catalog, detail: true });
    return r.phases[0].dealt / r.baseAtk * atk * 5 / 573;
  };
  near(per(52846, 53), 141, 0.6); near(per(18747, 50), 49, 0.6);
});

check('沒有特性、全 EXACT：對手扣血＝我方總攻，自己扣血＝對手總攻', () => {
  const r = D.simulate(one(card({ atk: 5000, def: 3000 }), 2), foeOf([{ atk: 700, def: 400 }, { atk: 300, def: 600 }]), { colorPct: 0 });
  assert.strictEqual(r.foeBaseAtk, 1300); // 兩張＋三個空格各 100
  near(r.dealt, 5400, 1e-6); near(r.taken, 1300, 1e-6); near(r.hp, 3400 - 1300, 1e-6); near(r.dealtPct, 5400 / 1300 * 100, 1e-6);
});

check('NEAR 傷害減半（對手打我不變）；BREAK 我打不出傷害、對手 5 倍', () => {
  const p = one(card({ atk: 5000, def: 90000 }), 0), o = foeOf([{ atk: 1000, def: 1000 }]);
  const base = D.simulate(p, o, { colorPct: 0 });
  const nr = D.simulate(p, o, { colorPct: 0, near: 100 }); near(nr.dealt, base.dealt / 2, 1e-6); near(nr.taken, base.taken, 1e-6);
  const br = D.simulate(p, o, { colorPct: 0, brk: 100 }); near(br.dealt, 0, 1e-6); near(br.taken, base.taken * 5, 1e-6);
});

check('範圍：第 3 張左 2 右 1 → 涵蓋階段 1～4；超出第 1～5 階段的部分截掉', () => {
  assert.deepStrictEqual(D.window5(2, 2, 1), [0, 3]);
  assert.deepStrictEqual(D.window5(0, 4, 9), [0, 4]);
  const c = card({ rl: 2, rr: 1, traits: ['範圍集中強化 III'] });
  const r = D.simulate(one(c, 2), none(), { colorPct: 0, catalog, detail: true });
  const up = r.phases.map((x) => Math.round(x.atk / r.baseAtk * 100));
  assert.deepStrictEqual(up, [153, 153, 153, 153, 100]);
});

check('各種觸發時機的次數：週期＝範圍內每階段一次；突入／餘波＝一次；外部／外圍＝範圍外', () => {
  const hits = (name) => {
    const r = D.simulate(one(card({ atk: 1000, rl: 1, rr: 1, traits: [name] }), 2), none(), { colorPct: 0, catalog, detail: true });
    const base = D.simulate(one(card({ atk: 1000 }), 2), none(), { colorPct: 0 });
    return Math.round((r.dealt - base.dealt) / (r.baseAtk * catalog[name].value / 100) * 100) / 100; // 攻擊技能打的是整隊總攻
  };
  assert.strictEqual(hits('週期攻擊 III'), 3); assert.strictEqual(hits('迴響攻擊 III'), 3);
  assert.strictEqual(hits('突入攻擊'), 1); assert.strictEqual(hits('餘波攻擊'), 1);
  assert.strictEqual(hits('開幕攻擊'), 1); assert.strictEqual(hits('極限攻擊 III'), 2);
  const atkPct = (name) => D.simulate(one(card({ rl: 1, rr: 0, traits: [name] }), 2), none(), { colorPct: 0, catalog, detail: true }).phases.map((x, i, a) => Math.round(x.atk / 1400 * 100));
  assert.deepStrictEqual(atkPct('外部增強 III'), [113, 113, 100, 113, 113]);
  assert.deepStrictEqual(atkPct('外圍增強 III'), [114, 100, 100, 114, 114]);
});

check('攻擊類特性用整隊目前總攻（含克制、色彩加成、難度、空格的 100），不是發動那張卡的攻', () => {
  const c = card({ atk: 10000, def: 1, traits: ['開幕攻擊 III'] });
  const opp = foeOf([{ color: G, atk: 0, def: 100 }]);
  const a = D.simulate(one(c, 0), opp, { level: 10, catalog });
  const b = D.simulate(one(card({ atk: 10000, def: 1 }), 0), opp, { level: 10, catalog });
  near(a.dealt - b.dealt, (10000 * 1.25 + 4 * 100) * 1.05 * 1.1 * 0.33, 0.01); // 對手總防沒有加減，傷害＝總攻 × 33%
});

check('回復不超過上限；血量破損（≤0）後回復無效', () => {
  const c = card({ atk: 0, def: 600, traits: ['終幕回復 III'] }); // 總防 1000
  const ok = D.simulate(one(c, 0), foeOf([{ atk: 500, def: 1 }]), { colorPct: 0, catalog, detail: true });
  near(ok.phases[0].heal, 180, 1e-6); // 第 1 階段挨 (500＋400)÷5＝180，回 200 但只回到上限
  const dead = D.simulate(one(c, 4), foeOf([{ atk: 20000, def: 1 }]), { colorPct: 0, catalog });
  assert.ok(dead.hp < 0); near(dead.healed, 0, 1e-6);
});

check('我方加防讓受到的傷害變少（假設）；多個加成預設加算，可改乘算', () => {
  const o = foeOf([{ atk: 1000, def: 100 }]);
  const guard = D.simulate(one(card({ traits: ['精神強化 III'] }), 0), o, { colorPct: 0, catalog });
  near(guard.taken, 1400 - 280 / 2, 1e-6); // 對手總攻 1400；第 1 階段挨的 280 因為防禦 ×2 減半
  const two = card({ traits: ['集中強化', '範圍集中強化 III'] });
  near(D.simulate(one(two, 0), none(), { colorPct: 0, catalog, detail: true }).phases[0].atk / 1400, 1 + 0.66 + 0.53, 1e-9);
  near(D.simulate(one(two, 0), none(), { colorPct: 0, stack: 'mul', catalog, detail: true }).phases[0].atk / 1400, 1.66 * 1.53, 1e-9);
});

check('對手特性（自訂數值）：加攻、攻擊、「非紅卡攻擊歸零」', () => {
  const mine = one(card({ colors: [B], atk: 1000, def: 100000 }), 0);
  const base = D.simulate(mine, foeOf([{ atk: 1000, def: 100 }]), { colorPct: 0 });
  const buffed = D.simulate(mine, foeOf([{ atk: 1000, def: 100, traits: [{ trigger: 'inPhase', effect: 'atkUp', value: 300 }] }]), { colorPct: 0 });
  near(buffed.taken - base.taken, 1400 * 3 / 5, 1e-6); // 加成乘在對手總攻上
  const hit = D.simulate(mine, foeOf([{ atk: 1000, def: 100, traits: [{ trigger: 'phaseEnd', effect: 'damagePctAtk', value: 198 }] }]), { colorPct: 0 });
  near(hit.taken - base.taken, 1400 * 1.98, 1e-6); // 對手總攻 1,400（一張 1,000＋四個空格）
  const iso = { color: -1, atk: 0, def: 100, rl: 0, rr: 4, traits: [{ trigger: 'inRange', effect: 'foeAtkZeroUnless', value: 1, color: R }] };
  near(D.simulate(mine, foeOf([iso]), { colorPct: 0 }).dealt, 0, 1e-6);
  const red = one(card({ colors: [R], atk: 1000, def: 1 }), 0);
  assert.ok(D.simulate(red, foeOf([iso]), { colorPct: 0 }).dealt > 0);
});

/* ---- 挑卡：和暴力解比對 ---- */
let seed = 20261126;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const names = TRAITS.traits.map((t) => t.name);
function randomCase(maxCards) {
  const pool = [];
  const n = ri(1, maxCards);
  for (let i = 0; i < n; i++) {
    const colors = [ri(0, 4)]; if (rnd() < 0.2) colors.push((colors[0] + ri(1, 4)) % 5);
    const traits = []; for (let k = ri(0, 2); k > 0; k--) traits.push(names[ri(0, names.length - 1)]);
    pool.push({ id: i, name: 'c' + i, recipe: 'r' + ri(0, maxCards - 2), colors, atk: ri(1, 60) * 100, def: ri(1, 60) * 100, rl: ri(0, 3), rr: ri(0, 3), traits });
  }
  const foe = foeOf([0, 1, 2, 3, 4].map(() => ({ color: ri(0, 4), atk: ri(0, 90) * 100, def: ri(1, 90) * 100, rl: ri(0, 2), rr: ri(0, 2), traits: rnd() < 0.4 ? [names[ri(0, names.length - 1)]] : [] })));
  const opts = { level: ri(0, 12), brk: ri(0, 40), near: ri(0, 20), minHp: rnd() < 0.5 ? 0 : ri(0, 80), unique: rnd() < 0.6, stack: rnd() < 0.3 ? 'mul' : 'add', priority: rnd() < 0.5 ? 'hp' : 'dmg', catalog };
  return { pool, foe, opts };
}
// 名次（和 deck.js 的 rankOf 分開寫，才比得出錯）
function keyOf(r, opts) {
  if (!(r.hp > 0 && r.hpPct >= (opts.minHp || 0) - 1e-9)) return [0, r.hp, r.lost, 0];
  if (opts.priority === 'hp' && r.lostPct >= 100 - 1e-9) return [2, Math.round(r.hpPct * 10), r.lost, r.hp];
  return [1, r.lost, r.hp, 0];
}
function above(a, b) { for (let i = 0; i < a.length; i++) { if (a[i] > b[i] + 1e-6) return true; if (a[i] < b[i] - 1e-6) return false; } return false; }
const sameKey = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
function brute(pool, foe, opts) {
  let best = null; const picks = [null, null, null, null, null], used = new Set(), usedR = new Set();
  const all = [];
  (function rec(pos) {
    if (pos === 5) {
      const filled = picks.filter(Boolean).length, groups = opts.unique === false ? pool.length : new Set(pool.map((c) => c.recipe)).size;
      if (filled < Math.min(5, groups)) return; // 卡夠就要放滿
      all.push(D.simulate(picks, foe, opts)); return;
    }
    rec(pos + 1);
    pool.forEach((c, i) => {
      if (used.has(i) || (opts.unique !== false && usedR.has(c.recipe))) return;
      used.add(i); usedR.add(c.recipe);
      for (const color of c.colors) { picks[pos] = { card: c, color }; rec(pos + 1); }
      picks[pos] = null; used.delete(i); usedR.delete(c.recipe);
    });
  })(0);
  for (const r of all) { const key = keyOf(r, opts); if (!best || above(key, best)) best = key; }
  return { best, all };
}

check('120 題隨機卡池（特性、範圍、多色、門檻）窮舉結果與暴力解一致，取捨線沒有被支配的組合', () => {
  let bad = 0, tradeoffs = 0;
  for (let t = 0; t < 120; t++) {
    const { pool, foe, opts } = randomCase(6);
    const o = D.optimize(pool, foe, Object.assign({ limit: 1e9 }, opts)), bf = brute(pool, foe, opts);
    assert.ok(o.exact);
    if (!sameKey(keyOf(o.best, opts), bf.best)) bad++;
    if (o.front.length > 1) tradeoffs++;
    for (const e of o.front) assert.ok(!bf.all.some((r) => r.lost > e.lost + 1e-4 && r.hpPct > e.hpPct + 1e-4), '取捨線上有被支配的組合');
    for (const r of bf.all) assert.ok(o.front.some((e) => e.lost >= r.lost - 1e-4 && e.hpPct >= r.hpPct - 1e-4), '取捨線漏了組合');
  }
  assert.strictEqual(bad, 0, bad + ' 題不一致');
  assert.ok(tradeoffs > 10, '扣血和剩血的取捨太少：' + tradeoffs);
});

check('卡很多時改用近似搜尋：和窮舉比，多數找到同樣的最好解，沒找到的也很接近', () => {
  let same = 0, worst = 1; const T = 20;
  for (let t = 0; t < T; t++) {
    const { pool, foe, opts } = randomCase(9);
    opts.minHp = 0; opts.priority = 'dmg';
    const a = D.optimize(pool, foe, Object.assign({ limit: 1 }, opts)), b = D.optimize(pool, foe, Object.assign({ limit: 1e9 }, opts));
    assert.ok(!a.exact && b.exact);
    const x = keyOf(a.best, opts), y = keyOf(b.best, opts);
    if (x[0] === y[0] && Math.abs(x[1] - y[1]) < 1e-4) same++; else if (y[0] === 1) worst = Math.min(worst, x[0] === 1 ? x[1] / y[1] : 0);
  }
  console.log('       近似搜尋：' + same + '/' + T + ' 題和窮舉一樣，最差的一題拿到最佳扣血的 ' + (worst * 100).toFixed(1) + '%');
  assert.ok(same >= T * 0.85 && worst > 0.97, same + ' / ' + worst);
});

check('速度：15 張卡窮舉、80 張卡近似，都在 10 秒內', () => {
  const mk = (n) => { const pool = []; for (let i = 0; i < n; i++) pool.push({ id: i, name: 'c' + i, recipe: 'r' + i, colors: [ri(0, 4)], atk: ri(1, 900) * 100, def: ri(1, 900) * 100, rl: ri(0, 2), rr: ri(0, 2), traits: [names[ri(0, 49)], names[ri(0, 49)]] }); return pool; };
  const { foe } = randomCase(3);
  for (const n of [15, 80]) {
    const t0 = Date.now(); const o = D.optimize(mk(n), foe, { catalog, brk: 5 });
    console.log('       ' + n + ' 張：' + (Date.now() - t0) + ' ms，試了 ' + o.tried + ' 種' + (o.exact ? '（窮舉）' : '（近似）'));
    assert.ok(o.best && Date.now() - t0 < (process.env.CI ? 60000 : 10000));
  }
});

/* ---- 自動配特性與範圍 ---- */
const POOL_NAMES = ['集中強化 III', '精神強化 III', '內在削弱', '開幕攻擊 III', '餘波回復 III', '範圍集中強化 III', '外圍增強 III', '內在眩惑'];
// 每張卡所有可能的配置（特性組合 × 範圍）
function configsOf(c, list, dup) {
  const locked = c.traits || [], free = Math.max(0, Math.min(3, c.slots) - locked.length), sets = [];
  (function rec(from, cur) {
    sets.push(cur.slice());
    if (cur.length === free) return;
    for (let k = from; k < list.length; k++) {
      if (!dup && locked.concat(cur).some((x) => D.traitBase(x) === D.traitBase(list[k]))) continue;
      cur.push(list[k]); rec(dup ? k : k + 1, cur); cur.pop();
    }
  })(0, []);
  const out = [];
  const ls = c.flex ? [...Array(c.flex.rl + 1).keys()] : [c.rl], rs = c.flex ? [...Array(c.flex.rr + 1).keys()] : [c.rr];
  for (const t of sets) for (const rl of ls) for (const rr of rs) out.push(Object.assign({}, c, { traits: locked.concat(t), rl, rr }));
  return out;
}

check('自動配特性：40 題小題目和「所有特性組合 × 範圍 × 位置」暴力解一致', () => {
  let kept = 0, ok = 0, okTotal = 0, dead = 0, deadTotal = 0, worstDead = 0; const T = 40;
  for (let t = 0; t < T; t++) {
    const { foe, opts } = randomCase(3);
    opts.stack = 'add';
    const list = POOL_NAMES.slice().sort(() => rnd() - 0.5).slice(0, 5);
    const three = t % 2 === 0; // 一半：三張各 1 格固定範圍；一半：兩張、最多 2 格、範圍也自己選
    const pool = [];
    for (let i = 0; i < (three ? 3 : 2); i++) pool.push({ id: 'k' + i, name: 'k' + i, recipe: 'k' + i, colors: [ri(0, 4)], atk: ri(5, 60) * 400, def: ri(5, 60) * 400,
      rl: three ? ri(0, 2) : 0, rr: three ? ri(0, 2) : 0, traits: [], auto: true, slots: three ? 1 : ri(1, 2), flex: three ? undefined : { rl: 1, rr: 1 } });
    const cfg = pool.map((c) => configsOf(c, list, false));
    let best = null;
    const picks = [null, null, null, null, null];
    (function rec(i) {
      if (i === pool.length) { const k = keyOf(D.simulate(picks, foe, opts), opts); if (!best || above(k, best)) best = k; return; }
      for (let pos = 0; pos < 5; pos++) {
        if (picks[pos]) continue;
        for (const c of cfg[i]) { picks[pos] = { card: c, color: c.colors[0] }; rec(i + 1); }
        picks[pos] = null;
      }
    })(0);
    const o = D.optimize(pool, foe, Object.assign({ auto: { traits: list, timeMs: 5000, starts: 60 } }, opts));
    const got = keyOf(o.best, opts);
    const same = sameKey(got, best);
    if (best[0] >= 1) { okTotal++; if (same) ok++; if (best[0] === 2) kept++; }
    else { // 怎麼配都達不到門檻：比「剩血」差多少（相對於數字大小）
      deadTotal++; if (same) dead++; else worstDead = Math.max(worstDead, Math.abs(got[1] - best[1]) / Math.max(1000, Math.abs(best[1])));
      assert.strictEqual(got[0], 0);
    }
  }
  console.log('       自動配特性：能達標的 ' + ok + '/' + okTotal + ' 題和暴力解一樣；怎麼配都達不到的 ' + dead + '/' + deadTotal + ' 題一樣，其餘剩血最多差 ' + (worstDead * 100).toFixed(1) + '%');
  assert.ok(okTotal >= 15, '能達標的題目太少：' + okTotal);
  assert.ok(kept >= 5, '「打贏後保血」且打得贏的題目太少：' + kept);
  assert.strictEqual(ok, okTotal, '能達標的題目有沒找到最佳的');
  assert.ok(worstDead < 0.1, '達不到門檻的題目差太多：' + worstDead);
});

check('打贏後保血：能打贏時挑剩血最多的（一樣才比扣血）；打不贏時還是比扣血', () => {
  // 兩張卡二選一：A 扣血超多但自己掉血，B 剛好打贏而且血掉得少
  const foe = foeOf([{ atk: 3000, def: 1000 }]);
  const A = { id: 'A', name: 'A', colors: [], atk: 90000, def: 4000, traits: [] }, B2 = { id: 'B', name: 'B', colors: [], atk: 3000, def: 40000, traits: [] };
  const run = (priority, f) => D.optimize([Object.assign({}, A, { recipe: 'x' }), Object.assign({}, B2, { recipe: 'x' })], f, { priority, catalog }).best;
  const hp = run('hp', foe), dmg = run('dmg', foe);
  assert.strictEqual(dmg.picks.find(Boolean).card.id, 'A');
  assert.strictEqual(hp.picks.find(Boolean).card.id, 'B');
  assert.ok(hp.lostPct >= 100 && hp.hpPct > dmg.hpPct);
  const tough = foeOf([{ atk: 3000, def: 10000000 }]); // 誰都打不贏
  assert.strictEqual(run('hp', tough).picks.find(Boolean).card.id, 'A');
  assert.strictEqual(D.rankOf(hp, { priority: 'hp' })[0], 2);
});

check('自動配特性：格數上限、指定特性、同名不重複、範圍上限、用不到的拿掉', () => {
  const { foe } = randomCase(3);
  const pool = [0, 1, 2, 3, 4, 5].map((i) => ({ id: 'k' + i, name: 'k' + i, recipe: 'k' + i, colors: [i % 5], atk: 3000 + i * 500, def: 4000, rl: 0, rr: 0,
    traits: i === 5 ? ['終幕回復 III'] : [], auto: true, slots: i === 0 ? 0 : i === 1 ? 1 : 3, flex: i % 2 ? { rl: 2, rr: 1 } : undefined }));
  pool[5].atk = 90000; // 一定會被選到，檢查指定的特性
  const names2 = TRAITS.traits.map((x) => x.name);
  const o = D.optimize(pool, foe, { catalog, auto: { traits: names2, timeMs: 1500 } });
  assert.ok(o.auto && o.best);
  let seenLocked = false;
  for (const e of [o.best].concat(o.front.map((f) => o.detail(f)))) {
    for (const p of e.picks.filter(Boolean)) {
      const c = p.card, src = pool.find((x) => x.id === c.id);
      assert.ok(c.traits.length <= Math.max(src.slots, src.traits.length), c.name + ' 特性超過格數');
      assert.strictEqual(new Set(c.traits.map(D.traitBase)).size, c.traits.length, '同一張裝了同名特性：' + c.traits);
      if (src.flex) assert.ok(c.rl >= 0 && c.rl <= src.flex.rl && c.rr >= 0 && c.rr <= src.flex.rr); else assert.ok(c.rl === src.rl && c.rr === src.rr);
      if (src.traits.length) { assert.ok(c.traits.includes('終幕回復 III'), '指定的特性不見了'); seenLocked = true; }
    }
  }
  assert.ok(seenLocked);
  // 對手沒有任何東西可打時，削弱對手攻擊的特性沒有差別也不會害處；只給一個完全沒效果的特性時應該被拿掉
  const weak = D.optimize([{ id: 'w', name: 'w', colors: [0], atk: 5000, def: 90000, traits: [], auto: true, slots: 3, flex: { rl: 4, rr: 4 } }], none(), { catalog, auto: { traits: ['集中強化 III'], timeMs: 500 } });
  const w = weak.best.picks.find(Boolean).card;
  assert.deepStrictEqual(w.traits, ['集中強化 III']);
  assert.strictEqual(w.rl + w.rr, 0, '用不到的範圍要收回來');
});

check('沒給 opts.auto 時，auto 卡照原本的特性算（行為不變）', () => {
  const { foe } = randomCase(3);
  const c = [{ id: 1, name: 'a', colors: [0], atk: 5000, def: 5000, traits: [], auto: true, slots: 3 }];
  const a = D.optimize(c, foe, { catalog }), b = D.optimize([Object.assign({}, c[0], { auto: false })], foe, { catalog });
  assert.ok(a.exact && !a.auto);
  near(a.best.lost, b.best.lost, 1e-9);
});

/* ---------------------------------------------------------------- 儲存的編組 */
const oppTeam = (id, name, atk, level) => ({ id, name, level: level || 0, opp: D.normOpp([{ color: Y, atk, def: 500, traits: ['突入攻擊 III'] }]), t: 1 });

check('對手整組：缺欄位補齊、缺 id／重複 id 補新的（資料不丟）、多的欄位保留', () => {
  const list = D.normOppTeams([{ name: '甲', opp: [{ atk: 900 }] }, { id: 'x', name: '', level: '5', opp: [], note: 'n' }, { id: 'x', name: '丙', opp: [] }, null]);
  assert.strictEqual(list.length, 3);
  assert.strictEqual(new Set(list.map((t) => t.id)).size, 3);
  assert.strictEqual(list[0].opp.length, 5); assert.deepStrictEqual(list[0].opp[0], { color: -1, atk: 900, def: '', rl: 0, rr: 0, traits: [] });
  assert.strictEqual(list[1].name, '未命名'); assert.strictEqual(list[1].level, 5); assert.strictEqual(list[1].note, 'n');
});

check('對手同名特性照存（遊戲裡看過同一張兩個同名的）；空不空、一不一樣的判斷', () => {
  const o = D.normOpp([{ traits: ['突入攻擊 III', '突入攻擊 III'] }]);
  assert.deepStrictEqual(o[0].traits, ['突入攻擊 III', '突入攻擊 III']);
  assert.ok(!D.oppEmpty(o)); assert.ok(D.oppEmpty([])); assert.ok(!D.oppEmpty([{ color: 0 }]));
  assert.strictEqual(D.oppSig(5, o), D.oppSig('5', JSON.parse(JSON.stringify(o))));
  assert.notStrictEqual(D.oppSig(5, o), D.oppSig(6, o));
});

check('存推薦：卡片脫鉤、只留做成的顏色；存起來的編組模擬結果和推薦完全一樣', () => {
  const foe = foeOf([{ color: Y, atk: 7300, def: 2700, rl: 1, rr: 1, traits: ['餘波攻擊 III'] }, { color: G, atk: 6800, def: 3400, traits: ['外圍增強 III'] }]);
  const pool = [card({ id: 'a', name: 'a', colors: [B, P], atk: 9000, def: 3000, rl: 1, traits: ['集中強化 III'], craft: { name: 'a', k: 0, sig: 's' } }), card({ id: 'b', name: 'b', colors: [R], atk: 4000, def: 9000, rr: 2, traits: ['精神強化 III'] })];
  const o = { catalog, level: 5, brk: 5 };
  const best = D.optimize(pool, foe, o).best;
  const slots = best.slots.map((sl) => D.snapshotCard(sl.card, sl.color));
  const again = D.simulate(D.teamPicks(JSON.parse(JSON.stringify(slots))), foe, o);
  near(again.lost, best.lost, 1e-6); near(again.hp, best.hp, 1e-6); near(again.baseAtk, best.baseAtk, 1e-6);
  const a = slots.find((c) => c && c.name === 'a');
  assert.strictEqual(a.colors.length, 1); assert.deepStrictEqual(a.craft, pool[0].craft);
  pool[0].traits.push('開幕攻擊'); pool[0].craft.sig = 'changed';
  assert.deepStrictEqual(a.traits, ['集中強化 III']); assert.strictEqual(a.craft.sig, 's');
  assert.strictEqual(D.normMyTeams([{ id: 'm', name: 'x', slots: [slots[0]] }])[0].slots.length, 5);
});

check('在製卡結果裡找回同一張：名次變了照樣找得到，內容不同就算作廢', () => {
  const c = (atk, rl) => ({ color: 0, atk, def: 10, slots: 2, rl, rr: 0 });
  const ref = Object.assign({ name: 'r', k: 1, sig: 's' }, c(200, 1));
  assert.strictEqual(D.findCraft([c(100, 1), c(200, 1)], ref), 1);
  assert.strictEqual(D.findCraft([c(200, 1), c(100, 1)], ref), 0);
  assert.strictEqual(D.findCraft([c(200, 0), c(100, 1)], ref), -1);
  assert.strictEqual(D.findCraft(undefined, ref), -1);
});

check('匯入合併：現有的一組都不丟；同 id 改過的兩份都留；舊備份檔（沒有編組）不影響現有的', () => {
  const cur = { oppTeams: [oppTeam('o1', '甲', 900), oppTeam('o2', '乙', 800)], myTeams: [{ id: 'm1', name: 'A', slots: [] }], oppBak: { o1: { level: 0, opp: [] } }, trash: [{ kind: 'opp', team: oppTeam('z', 'z', 1) }], myId: 'm1' };
  const old = D.mergeDeck(cur, { opp: [], level: 3 });
  assert.deepStrictEqual(old.oppTeams.map((t) => t.name), ['甲', '乙']); assert.strictEqual(old.myTeams.length, 1); assert.strictEqual(old.level, 3);
  assert.strictEqual(old.oppId, ''); assert.strictEqual(old.trash.length, 1); assert.deepStrictEqual(old.oppBak, cur.oppBak);
  const inc = { oppTeams: [oppTeam('o1', '甲', 111), oppTeam('o2', '乙', 800), oppTeam('o9', '乙', 5)], opp: [], oppId: 'o1', myVs: 'o9' };
  const m = D.mergeDeck(cur, inc);
  assert.strictEqual(m.oppTeams.length, 4);
  assert.strictEqual(m.oppTeams.find((t) => t.id === 'o1').opp[0].atk, 900, '現有的被匯入檔蓋掉了');
  const imported = m.oppTeams.find((t) => t.id === m.oppId);
  assert.strictEqual(imported.opp[0].atk, 111); assert.notStrictEqual(imported.id, 'o1'); assert.strictEqual(imported.name, '甲（匯入）');
  assert.strictEqual(m.oppTeams.find((t) => t.id === m.myVs).name, '乙 (2)');
  assert.strictEqual(new Set(m.oppTeams.map((t) => t.name)).size, 4);
  // 只帶編組的檔案（沒有對手、卡池）：其他的照現在的
  const part = D.mergeDeck({ opp: [1], pool: [2], level: 7, oppTeams: [], myTeams: [], oppId: 'k' }, { myTeams: [{ id: 'm5', name: 'B', slots: [] }] });
  assert.deepStrictEqual([part.opp, part.pool, part.level, part.oppId, part.myTeams.length], [[1], [2], 7, 'k', 1]);
  // 同一份再匯入一次不會一直變多
  assert.strictEqual(D.mergeDeck(m, inc).oppTeams.length, 4);
});

console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
process.exit(fail ? 1 : 0);
