'use strict';
// 自動製卡流程（src/craft.js）：用「假的配方世界」（答案可以暴力算出來）測跳過規則、舊資料相容、中斷續跑、取捨線掃描
const assert = require('assert');
const C = require('../src/craft.js');

let pass = 0, fail = 0;
async function check(name, fn) { try { await fn(); pass++; console.log('  ok  ', name); } catch (e) { fail++; console.log('  FAIL', name, '\n      ', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n       ') : e); } }
function rng(seed) { let s = seed >>> 0 || 1; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const clone = (o) => JSON.parse(JSON.stringify(o));

/* 假的配方：幾個區域（攻、防、特性格、範圍左右、能不能轉色），一種擺法＝一組填滿的區域＋懲罰 0～2。
   solve(v, T)：照 v 的條件（門檻、轉色、基礎攻擊至少、懲罰上限）在所有擺法裡挑目標最好的。
   每題有個「難度」（毫秒）：比時限 T 大就回報時間到，給一個次好的解（或沒找到）。 */
function world(seed, opts) {
  opts = opts || {};
  const r = rng(seed), ri = (a, b) => a + Math.floor(r() * (b - a + 1));
  const zones = [];
  // 區域偏攻或偏防（像真的配方），特性格／範圍只有少數區域有
  for (let i = 0; i < 7; i++) { const a = ri(0, 8); zones.push({ atk: a * 100, def: Math.max(0, 8 - a + ri(-2, 2)) * 100, slot: r() < 0.25 ? 1 : 0, rl: r() < 0.2 ? 1 : 0, rr: r() < 0.2 ? ri(1, 2) : 0, turn: i >= 5 ? 2 : -1 }); }
  const pl = [];
  for (let m = 1; m < 128; m++) for (let P = 0; P < 3; P++) {
    if (r() < 0.45) continue; // 有些組合做不到
    const zs = zones.filter((_, i) => m & (1 << i));
    const A = zs.reduce((a, z) => a + z.atk, 0), D = zs.reduce((a, z) => a + z.def, 0), mult = 1 - (P / 3) * (P / 3);
    pl.push({ A, D, P, fa: A * mult, fd: D * mult, got: [Math.min(3, zs.reduce((a, z) => a + z.slot, 0)), Math.min(4, zs.reduce((a, z) => a + z.rl, 0)), Math.min(4, zs.reduce((a, z) => a + z.rr, 0))], turns: zs.filter((z) => z.turn >= 0).map((z) => z.turn) });
  }
  const sumOf = (k) => Math.min(k === 'slot' ? 3 : 4, zones.reduce((a, z) => a + z[k], 0));
  const points = [];
  for (let s = 0; s <= sumOf('slot'); s++) for (let l = 0; l <= sumOf('rl'); l++) for (let q = 0; q <= sumOf('rr'); q++) points.push([s, l, q]);
  points.sort((a, b) => (a[0] + a[1] + a[2]) - (b[0] + b[1] + b[2]) || b[0] - a[0]);
  const plan = { colors: [0, 2], points, main: 0 };
  const hash = (s) => { let x = 2166136261; for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619); return (x >>> 0) % 100; };
  let calls = 0;
  let lbUsed = 0;
  function solve(v, T, lb) {
    calls++;
    const goal = v.minA !== undefined ? 'front' : v.goal;
    const ok = pl.filter((p) => C.le3([v.slots, v.rl, v.rr], p.got) && (v.want < 0 || p.turns.indexOf(v.want) >= 0) && (!(v.minA > 0) || p.A >= v.minA) && (v.p === undefined || p.P <= v.p));
    ok.sort((a, b) => C.valOf(goal, b.fa, b.fd) - C.valOf(goal, a.fa, a.fd));
    // 下界一定要來自符合這題條件的解：最佳值不能比它低（不然就是拿錯了解當下界）
    if (lb !== undefined) { lbUsed++; if (!ok.length || !(C.valOf(goal, ok[0].fa, ok[0].fd) > lb)) throw new Error('下界不合法：' + JSON.stringify(v) + ' lb=' + lb + ' 最佳=' + (ok[0] ? C.valOf(goal, ok[0].fa, ok[0].fd) : '沒解')); }
    const d = opts.hard ? hash(JSON.stringify(v)) : 0;
    const timeout = d > T;
    const pick = timeout ? ok[Math.min(ok.length - 1, 1 + (d % 3))] : ok[0];
    const res = pick && !(timeout && d % 5 === 0) ? { fa: pick.fa, fd: pick.fd, A: pick.A, got: pick.got.slice(), P: pick.P, pieces: [{ color: v.color, size: 1, eff: 100, stack: pl.indexOf(pick), names: ['紅1格'], qr: [[pl.indexOf(pick), -1]] }] } : null;
    return Promise.resolve({ status: timeout ? 'timeout' : 'proved', ms: Math.min(d, T), res });
  }
  return { zones, pl, plan, solve, sums: C.atkSums(zones), calls: () => calls, lbUsed: () => lbUsed };
}

// 舊版 runCraft 的內層迴圈（app.template.html 2026-11-25 版）照抄，拿來比對
async function oldCraft(w, T) {
  const cands = [];
  for (const color of w.plan.colors) for (const goal of C.GOALS) {
    const solved = [], dead = [];
    for (const q of w.plan.points) {
      if (solved.some((x) => C.le3(x.q, q) && C.le3(q, x.got)) || dead.some((d) => C.le3(d, q))) continue;
      const v = { color, goal, want: color !== w.plan.main ? color : -1, slots: q[0], rl: q[1], rr: q[2] };
      const out = await w.solve(v, T);
      if (!out.res) { dead.push(q); continue; }
      const got = out.res.got; solved.push({ q, got });
      const atk = Math.round(out.res.fa), def = Math.round(out.res.fd);
      if (atk <= 0 || def <= 0) continue;
      if (cands.some((c) => c.color === color && c.atk === atk && c.def === def && c.slots === got[0] && c.rl === got[1] && c.rr === got[2])) continue;
      cands.push({ color, goal, v, atk, def, slots: got[0], rl: got[1], rr: got[2], status: out.status, pieces: out.res.pieces });
    }
  }
  return { sig: 'S', cands, t: 1 };
}
const run = (w, done, T, fine, extra) => C.runRecipe(Object.assign({ plan: w.plan, done, T, fine, cap: 3, sums: w.sums, solve: w.solve }, extra || {}));
const strip = (t) => Object.fromEntries(Object.entries(t).map(([key, r]) => [key, [r.st, r.got && r.got.join(), r.fa, r.fd, r.A]]));
const cardKey = (c) => [c.color, c.atk, c.def, c.slots, c.rl, c.rr].join(',');
const sameCard = (a, b) => cardKey(a) === cardKey(b);
// 前面的卡一張都沒少、位置沒變、攻防沒變（狀態只允許 timeout → proved）
function assertPrefix(before, after, msg) {
  assert.ok(after.length >= before.length, msg + '：卡變少了');
  before.forEach((c, k) => {
    assert.ok(sameCard(c, after[k]), msg + '：第 ' + k + ' 張被換掉了');
    assert.ok(c.status !== 'proved' || after[k].status === 'proved', msg + '：第 ' + k + ' 張的「已證明」不見了');
  });
}
// 5 維（同色）取捨線：攻、防、特性格、左、右都不輸
const dominates = (a, b) => a.color === b.color && a.atk >= b.atk && a.def >= b.def && a.slots >= b.slots && a.rl >= b.rl && a.rr >= b.rr;
function bruteFront(w) {
  const out = [];
  for (const color of w.plan.colors) for (const p of w.pl) {
    if (color !== w.plan.main && p.turns.indexOf(color) < 0) continue;
    const c = { color, atk: Math.round(p.fa), def: Math.round(p.fd), slots: p.got[0], rl: p.got[1], rr: p.got[2] };
    if (c.atk > 0 && c.def > 0) out.push(c);
  }
  return out.filter((c) => !out.some((o) => o !== c && dominates(o, c) && cardKey(o) !== cardKey(c)));
}

(async () => {
  console.log('自動製卡流程（src/craft.js）');

  await check('不掃取捨線、題目都很快：解的題目和做出的卡和舊版完全一樣（20 個假配方）', async () => {
    for (let s = 1; s <= 20; s++) {
      const w1 = world(s), w2 = world(s);
      const old = await oldCraft(w1, 1000);
      const done = C.newDone('S');
      const r = await run(w2, done, 1000, false, { lowerBound: false });
      assert.strictEqual(r.cancelled, false);
      assert.strictEqual(w2.calls(), w1.calls(), '解的題數不同（種子 ' + s + '）');
      assert.deepStrictEqual(done.cands.map(cardKey), old.cands.map(cardKey), '卡不同（種子 ' + s + '）');
    }
  });

  await check('有時間到的題目時，同樣時限下也和舊版一樣（跳過規則照舊用沒證明的解）', async () => {
    for (let s = 1; s <= 20; s++) {
      const w1 = world(s, { hard: true }), w2 = world(s, { hard: true });
      const old = await oldCraft(w1, 50);
      const done = C.newDone('S');
      await run(w2, done, 50, false, { lowerBound: false });
      assert.strictEqual(w2.calls(), w1.calls(), '解的題數不同（種子 ' + s + '）');
      assert.deepStrictEqual(done.cands.map(cardKey), old.cands.map(cardKey), '卡不同（種子 ' + s + '）');
    }
  });

  await check('舊版的結果讀進來：卡一張不少、位置不變；已證明涵蓋的題目不重解，其餘重解', async () => {
    let reSolved = 0, skippedByProof = 0;
    for (let s = 1; s <= 20; s++) {
      const w0 = world(s, { hard: true });
      const old = await oldCraft(w0, 50);
      const before = clone(old.cands);
      const done = clone(old);
      assert.ok(!C.isComplete(done, true) && C.isComplete(done, false), '舊資料：粗的算做完、細的還沒做完');
      const st0 = C.stats(done);
      assert.strictEqual(st0.old, true); assert.strictEqual(st0.tasks, old.cands.length);
      const w = world(s, { hard: true });
      await run(w, done, 50, false);
      assertPrefix(before, done.cands, '種子 ' + s);
      // 舊資料證明過的題目，這次一定沒再解
      const provedOld = old.cands.filter((c) => c.status === 'proved').map((c) => C.keyGoal(c.color, c.goal, [c.v.slots, c.v.rl, c.v.rr]));
      for (const k of provedOld) { assert.ok(done.tasks[k], k); assert.strictEqual(done.tasks[k].n, 1, '已證明的題目被重解：' + k); skippedByProof++; }
      reSolved += w.calls();
    }
    assert.ok(skippedByProof > 20 && reSolved > 0, '測試資料太少：' + skippedByProof + '／' + reSolved);
  });

  await check('中途停掉（停在題目之間、或停在題目進行中）→ 存檔 → 重開續跑：結果和一次做完一樣', async () => {
    for (let s = 1; s <= 12; s++) for (const midSolve of [false, true]) {
      const wa = world(s, { hard: true });
      const full = C.newDone('S');
      await run(wa, full, 50, true);
      let saved = C.newDone('S'), rounds = 0, k = 3 + (s % 5);
      for (;;) {
        rounds++;
        const w = world(s, { hard: true });
        const done = clone(saved); // 從存檔讀回來
        let n = 0;
        const solve = midSolve ? (v, T) => (++n === k ? Promise.resolve({ status: 'stopped', ms: 1, res: null }) : w.solve(v, T)) : w.solve;
        const r = await C.runRecipe({ plan: w.plan, done, T: 50, fine: true, cap: 3, sums: w.sums, solve, isCancelled: () => !midSolve && n >= k, onTask: () => { n += midSolve ? 0 : 1; } });
        assertPrefix(saved.cands, done.cands, '續跑第 ' + rounds + ' 次');
        saved = clone(done);
        if (!r.cancelled) break;
        assert.ok(rounds < 400, '停不下來');
      }
      assert.ok(rounds > 2, '沒有真的中斷到');
      assert.deepStrictEqual(saved.cands.map(cardKey).sort(), full.cands.map(cardKey).sort(), '卡不同（種子 ' + s + '）');
      assert.deepStrictEqual(strip(saved.tasks), strip(full.tasks), '題目紀錄不同（種子 ' + s + '）');
    }
  });

  await check('取捨線掃描：每題都證明時，做出的卡涵蓋暴力列舉的整條取捨線（5 維、每個顏色）；三種目標漏掉不少', async () => {
    let missed3 = 0, total = 0;
    for (let s = 1; s <= 30; s++) {
      const w = world(s);
      const done = C.newDone('S');
      await run(w, done, 1000, true);
      const front = bruteFront(w);
      total += front.length;
      for (const f of front) assert.ok(done.cands.some((c) => dominates(c, f)), '漏了 ' + cardKey(f) + '（種子 ' + s + '）');
      const coarse = await oldCraft(world(s), 1000);
      missed3 += front.filter((f) => !coarse.cands.some((c) => dominates(c, f))).length;
    }
    console.log('       取捨線 ' + total + ' 點，三種目標漏掉 ' + missed3 + ' 點');
    assert.ok(missed3 > 0);
  });

  await check('接著找最佳：時限加長後只重解沒證明的；每題的結果不會變差；卡只增不減', async () => {
    for (let s = 1; s <= 15; s++) {
      const done = C.newDone('S');
      await run(world(s, { hard: true }), done, 20, true);
      const before = clone(done);
      const w = world(s, { hard: true });
      await run(w, done, 80, true);
      assertPrefix(before.cands, done.cands, '種子 ' + s);
      for (const [k, r0] of Object.entries(before.tasks)) {
        const r1 = done.tasks[k];
        assert.ok(r1, '紀錄不見了：' + k);
        if (r0.st === 'proved' || r0.st === 'none') assert.strictEqual(r1.n, r0.n, '已證明的被重解：' + k);
        const goal = k[0] === 'f' ? 'front' : k.split('|')[2];
        if (r0.got) assert.ok(r1.got && C.valOf(goal, r1.fa, r1.fd) >= C.valOf(goal, r0.fa, r0.fd) - 1e-6, '結果變差：' + k);
      }
      // 時限夠長（≥ 所有難度）時，全部證明
      await run(world(s, { hard: true }), done, 1000, true);
      const st = C.stats(done);
      assert.strictEqual(st.timeout, 0, '還有沒證明的（種子 ' + s + '）');
    }
  });

  await check('isComplete／stats：做完的標記、舊資料的統計', async () => {
    const w = world(3);
    const done = C.newDone('S');
    assert.ok(!C.isComplete(done, false));
    await run(w, done, 1000, true);
    delete done.partial; done.fine = true;
    assert.ok(C.isComplete(done, true) && C.isComplete(done, false));
    const st = C.stats(done);
    assert.ok(st.tasks > 0 && st.proved + st.none === st.tasks && !st.old);
    assert.deepStrictEqual(C.atkSums([{ atk: 100 }, { atk: 100 }, { atk: 250 }, { atk: 0 }]), [0, 100, 200, 250, 350, 450]);
  });

  await check('合併規則：已證明的不會被沒證明的蓋掉；比較差的新解不會蓋掉比較好的舊解', async () => {
    const a = { q: [0, 0, 0], st: 'proved', lim: 10, n: 1, got: [0, 0, 0], fa: 100, fd: 100, k: 0 };
    assert.strictEqual(C.mergeRec(a, { q: [0, 0, 0], st: 'timeout', lim: 50, n: 1, got: [0, 0, 0], fa: 300, fd: 300, k: 1 }, 'balanced').st, 'proved');
    const b = { q: [0, 0, 0], st: 'timeout', lim: 0, n: 1, got: [1, 0, 0], fa: 500, fd: 500, k: 0 };
    const m = C.mergeRec(b, { q: [0, 0, 0], st: 'timeout', lim: 50, n: 1, got: [0, 0, 0], fa: 100, fd: 100, k: 3 }, 'balanced');
    assert.strictEqual(m.k, 0); assert.strictEqual(m.fa, 500); assert.strictEqual(m.lim, 50); assert.strictEqual(m.n, 2);
    const m2 = C.mergeRec(b, { q: [0, 0, 0], st: 'none?', lim: 50, n: 1 }, 'balanced');
    assert.strictEqual(m2.k, 0); assert.strictEqual(m2.st, 'timeout');
  });

  await check('存檔壓縮：壓過再展開和原本一模一樣（舊版格式、新版逐題紀錄、做到一半、停掉的、空擺法）；壓過的再壓不變；舊格式照樣讀', async () => {
    let before = 0, after = 0;
    for (let s = 1; s <= 12; s++) {
      const w = world(s, { hard: true });
      const old = await oldCraft(w, 50);
      old.cands.forEach((c, i) => { c.pieces = [{ color: c.color, size: 3 + (i % 3), eff: i % 2 ? 254.5 : 100, stack: i, names: ['紅' + (3 + (i % 3)) + '格', '紫5格'], qr: [[i, -2], [-1, 3], [0, 0]] }]; });
      old.cands.push(Object.assign({}, old.cands[0] || { color: 0, goal: 'atk', v: {}, atk: 1, def: 1, slots: 0, rl: 0, rr: 0, status: 'timeout' }, { pieces: [] }));
      const done = clone(old);
      for (const d of [clone(old), (await run(world(s, { hard: true }), done, 50, true), done)]) {
        const p = C.packDoneSafe(d);
        assert.notStrictEqual(p, d, '沒壓到（種子 ' + s + '）');
        const back = C.unpackDone(JSON.parse(JSON.stringify(p)));
        assert.ok(C.same(back, JSON.parse(JSON.stringify(d))), '展開後不一樣（種子 ' + s + '）');
        assert.strictEqual(C.packDone(p), p, '壓過的又被壓');
        assert.strictEqual(C.unpackDone(d), d, '沒壓的被改');
        before += JSON.stringify(d).length; after += JSON.stringify(p).length;
      }
    }
    // 名稱裡有分隔符號、擺法格式不是預期的（欄位缺）之類對不上的情形：照原格式存（不丟資料）
    const weird = { sig: 'S', cands: [{ color: 0, atk: 1, def: 1, slots: 0, rl: 0, rr: 0, pieces: [{ color: 0, size: 1, eff: 100, stack: 0, names: ['a|b/c'], qr: [[0, 0]] }] }] };
    assert.strictEqual(C.packDoneSafe(weird), weird);
    const odd = { sig: 'S', cands: [{ color: 0, atk: 1, def: 1, slots: 0, rl: 0, rr: 0, pieces: [{ id: 3 }] }] };
    assert.strictEqual(C.packDoneSafe(odd), odd);
    console.log('       製卡結果 ' + before + ' → ' + after + ' 字（' + Math.round(after / before * 100) + '%）');
  });

  await check('下界：每題都證明時，帶下界和不帶下界的結果一樣；下界都合法（來自符合條件的解）；有用到', async () => {
    let used = 0;
    for (let s = 1; s <= 20; s++) {
      const a = C.newDone('S'), b = C.newDone('S');
      await run(world(s), a, 1000, true, { lowerBound: false });
      const w = world(s);
      await run(w, b, 1000, true);
      used += w.lbUsed();
      assert.deepStrictEqual(strip(b.tasks), strip(a.tasks), '題目紀錄不同（種子 ' + s + '）');
      assert.deepStrictEqual(b.cands.map(cardKey).sort(), a.cands.map(cardKey).sort(), '卡不同（種子 ' + s + '）');
    }
    console.log('       下界用了 ' + used + ' 次');
    assert.ok(used > 100);
  });

  await check('同時做好幾條鏈（par 4）：每題的結果和依序做一樣、卡一樣；中途停掉再續跑也一樣', async () => {
    for (let s = 1; s <= 12; s++) {
      const a = C.newDone('S'), b = C.newDone('S');
      await run(world(s, { hard: true }), a, 50, true);
      await run(world(s, { hard: true }), b, 50, true, { par: 4 });
      assert.deepStrictEqual(strip(b.tasks), strip(a.tasks), '題目紀錄不同（種子 ' + s + '）');
      assert.deepStrictEqual(b.cands.map(cardKey).sort(), a.cands.map(cardKey).sort(), '卡不同（種子 ' + s + '）');
      let saved = C.newDone('S'), rounds = 0;
      for (;;) {
        const w = world(s, { hard: true }); let n = 0;
        const d = clone(saved);
        const r = await run(w, d, 50, true, { par: 4, isCancelled: () => n >= 4, onTask: () => { n++; } });
        assertPrefix(saved.cands, d.cands, '續跑');
        saved = clone(d); rounds++;
        if (!r.cancelled) break;
        assert.ok(rounds < 500);
      }
      assert.deepStrictEqual(strip(saved.tasks), strip(a.tasks), '續跑後題目紀錄不同（種子 ' + s + '）');
    }
  });

  await check('接著找最佳的預估：試過同樣或更長時間的不算；同時解照鏈排（鏈不夠時跑不滿）；配方之間依序；舊版結果不被改動', async () => {
    assert.deepStrictEqual(C.roundLimits(60000), [60000, 240000, 960000]);
    assert.deepStrictEqual(C.roundLimits(7200000), [7200000]);
    const rec = (st, lim) => ({ q: [0, 0, 0], st, lim });
    const d = { tasks: {
      'g|0|atk|0,0,0': rec('timeout', 60000), 'g|0|atk|1,0,0': rec('timeout', 60000), 'g|0|atk|2,0,0': rec('timeout', 60000),
      'g|0|def|0,0,0': rec('none?', 60000), 'f|0|2|0|0,0,0': rec('timeout', 60000),
      'g|0|def|1,0,0': rec('proved', 60000), 'f|0|1|0|0,0,0': rec('none', 60000), 'g|2|atk|0,0,0': rec('timeout', 240000),
    } };
    assert.strictEqual(C.estimate([d], 60000, 4).n, 0, '60 秒都試過了');
    assert.deepStrictEqual(C.estimate([d], 240000, 1), { n: 5, ms: 5 * 240000 });
    assert.deepStrictEqual(C.estimate([d], 240000, 4), { n: 5, ms: 3 * 240000 }, '最長的鏈有 3 題');
    assert.deepStrictEqual(C.estimate([d, null, d], 240000, 4), { n: 10, ms: 6 * 240000 });
    assert.deepStrictEqual(C.estimate([d], 960000, 2), { n: 6, ms: 3 * 960000 });
    const old = { cands: [{ color: 0, goal: 'atk', v: { slots: 0, rl: 0, rr: 0 }, atk: 1, def: 1, slots: 0, rl: 0, rr: 0, status: 'timeout' }] };
    const before = JSON.stringify(old);
    assert.strictEqual(C.estimate([old], 60000, 4).n, 1, '舊版結果不知道用了多久，要重解');
    assert.strictEqual(JSON.stringify(old), before);
    // 和真的流程對照：估的題數是實際重解舊題目的上限
    for (let s = 1; s <= 12; s++) {
      const done = C.newDone('S');
      await run(world(s, { hard: true }), done, 20, true);
      const keys = new Set(Object.keys(done.tasks)), n0 = Object.fromEntries(Object.entries(done.tasks).map(([k, r]) => [k, r.n]));
      assert.strictEqual(C.estimate([done], 20, 4).n, 0);
      const est = C.estimate([done], 80, 4);
      await run(world(s, { hard: true }), done, 80, true);
      const redone = [...keys].filter((k) => done.tasks[k].n > n0[k]).length;
      assert.ok(redone <= est.n && est.ms <= est.n * 80, '種子 ' + s + '：估 ' + est.n + '，實際重解 ' + redone);
    }
  });

  console.log('\n' + pass + ' 通過, ' + fail + ' 失敗');
  process.exit(fail ? 1 : 0);
})();
