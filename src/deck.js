/* 編組（CONNECT）推薦：模擬五個階段的戰鬥，挑卡、排順序，讓對手扣最多血、自己剩最多血。
 *
 * 已用遊戲截圖驗證（notes_deck.md）：
 *   - 我方總攻（防）＝ Σ(卡 × 顏色克制 1.25) × (1＋每種顏色 5%) × (1＋難度等級×1%)；空格算 100／100。
 *   - 加成「+X%」＝總值 × (1＋X)；削弱「下降 X%」＝對手數值 ÷ (1＋X)。
 *   - 削對手防禦會讓我的傷害 × (1＋X)（由傷害飄字反推）。
 *   - 攻擊類特性的「目前攻擊力」是那張卡自己的攻擊力（使用者確認）。
 *   - 兩邊的規則對稱（使用者確認；戰鬥截圖吻合）：對手空格也算 100／100、對手剋我方時它那張也 ×1.25、
 *     防禦的增減兩邊都反映在承受的傷害上、特性的算法相同。只有難度倍率和色彩加成是我方才有（截圖上對手總值就是直接相加），
 *     NEAR／BREAK 是玩家打歌的準度。
 * 還是假設（之後實測可能要改）：
 *   - 血量上限＝戰鬥開始時（沒有任何特性時）的總防。
 *   - 同一階段多個加成預設「加算」（可改乘算）。
 *   - 單卡攻擊力包含克制、色彩加成、難度與當下的加攻特性；特性傷害也受對手防禦增減影響。
 *   - 回復以血量上限計算、不超過上限；血量 ≤ 0（破損）後回復無效。同一時間點先算傷害、再算回復。
 *   - 沒有算共鳴 5 倍。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DeckOpt = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // 顏色索引：0 紅、1 黃、2 綠、3 藍、4 紫。BEATS[a] ＝ a 剋的顏色（紅→綠→紫→黃→藍→紅）
  const BEATS = [2, 3, 4, 0, 1];
  const ADV = 1.25, EMPTY = 100, N = 5;
  const num = (v) => Math.max(0, +v || 0);
  const isColor = (c) => Number.isInteger(c) && c >= 0 && c < 5;
  const advantage = (mine, foe) => isColor(mine) && isColor(foe) && BEATS[mine] === foe;
  const difficulty = (level) => 1 + num(level) * 0.01;

  // 特性在第 i 格（0 起算）、範圍左 l 右 r 時涵蓋的階段
  const window5 = (i, l, r) => [Math.max(0, i - (l | 0)), Math.min(N - 1, i + (r | 0))];
  const DURING = { inPhase: 1, outPhase: 1, inRange: 1, outRange: 1 };
  function activeDuring(trigger, p, i, lo, hi) {
    if (trigger === 'inPhase') return p === i;
    if (trigger === 'outPhase') return p !== i;
    if (trigger === 'inRange') return p >= lo && p <= hi;
    if (trigger === 'outRange') return p < lo || p > hi;
    return false;
  }
  function firesAt(trigger, p, atStart, i, lo, hi) {
    if (atStart) return (trigger === 'phaseStart' && p === i) || (trigger === 'phaseStartOrEnd' && p === i) || (trigger === 'rangeEnter' && p === lo) || (trigger === 'rangePhaseStart' && p >= lo && p <= hi);
    return (trigger === 'phaseEnd' && p === i) || (trigger === 'phaseStartOrEnd' && p === i) || (trigger === 'rangeExit' && p === hi) || (trigger === 'rangePhaseEnd' && p >= lo && p <= hi);
  }

  // 特性可以給名稱（查 catalog）或直接給 { trigger, effect, value, color }
  function resolveTraits(list, catalog) {
    const out = [];
    for (const t of list || []) {
      const d = typeof t === 'string' ? (catalog && catalog[t]) : t;
      if (d && d.trigger && d.effect) out.push({ trigger: d.trigger, effect: d.effect, value: num(d.value), color: d.color });
    }
    return out;
  }

  // 一側五張卡攤平成特性清單：每個帶著位置與涵蓋範圍
  function flatten(cards, catalog) {
    const list = [];
    cards.forEach((c, i) => {
      if (!c) return;
      const [lo, hi] = window5(i, c.rl, c.rr);
      for (const t of resolveTraits(c.traits, catalog)) list.push({ t, i, lo, hi });
    });
    return list;
  }

  /* picks[i] ＝ null（空欄）或 { card, color }；opp[i] ＝ { color, atk, def, rl, rr, traits }
     opts: { level, colorPct（每種顏色 +%，預設 5）, near, brk（NEAR／BREAK 比例 %）, stack: 'add'|'mul', catalog, detail } */
  function simulate(picks, opp, opts) {
    opts = opts || {};
    const mul = opts.stack === 'mul';
    const pct = opts.colorPct === undefined || opts.colorPct === '' ? 5 : num(opts.colorPct);
    const kinds = new Set(); let advCount = 0;
    const myAdv = [], foeAdv = [];
    for (let i = 0; i < N; i++) {
      const p = picks[i], o = opp && opp[i];
      const mc = p ? p.color : -1, fc = o ? o.color : -1;
      if (p && isColor(mc)) kinds.add(mc);
      myAdv.push(p && advantage(mc, fc) ? ADV : 1);
      foeAdv.push(p && advantage(fc, mc) ? ADV : 1);
      if (myAdv[i] > 1) advCount++;
    }
    const K = (1 + pct * kinds.size / 100) * difficulty(opts.level);
    const myCard = [], foeCard = [], slots = [];
    let baseA = 0, baseD = 0, foeA = 0, foeD = 0;
    for (let i = 0; i < N; i++) {
      const p = picks[i], o = (opp && opp[i]) || {};
      const a = (p ? num(p.card.atk) : EMPTY) * myAdv[i], d = (p ? num(p.card.def) : EMPTY) * myAdv[i];
      baseA += a; baseD += d; myCard.push(a * K);
      const has = num(o.atk) > 0 || num(o.def) > 0; // 沒填數值＝空格，和我方一樣算 100／100
      const fa = (has ? num(o.atk) : EMPTY) * foeAdv[i]; foeA += fa; foeD += (has ? num(o.def) : EMPTY) * foeAdv[i]; foeCard.push(fa);
      slots.push({ card: p ? p.card : null, color: p ? p.color : -1, mult: myAdv[i], atk: a, def: d });
    }
    baseA *= K; baseD *= K;
    const mine = flatten(picks.map((p) => (p ? p.card : null)), opts.catalog);
    const theirs = flatten([0, 1, 2, 3, 4].map((i) => (opp && opp[i]) || null), opts.catalog);
    const brk = Math.min(1, num(opts.brk) / 100), near = Math.min(1 - brk, num(opts.near) / 100), exact = 1 - brk - near;
    let hp = baseD, foeHp = foeD, dealt = 0, taken = 0, healed = 0, minHp = baseD;
    const phases = opts.detail ? [] : null;

    const join = (acc, v) => (mul ? acc * (1 + v / 100) : acc + v / 100);
    for (let p = 0; p < N; p++) {
      // 這個階段持續中的加成／削弱
      let mAtkUp = 1, mDefUp = 1, mAtkDn = 1, mDefDn = 1, fAtkUp = 1, fDefUp = 1, fAtkDn = 1, fDefDn = 1, myZero = false, foeZero = false, myCrit = 1, foeCrit = 1;
      for (let side = 0; side < 2; side++) {
        const list = side ? theirs : mine;
        for (let k = 0; k < list.length; k++) {
          const x = list[k], t = x.t;
          if (!DURING[t.trigger] || !activeDuring(t.trigger, p, x.i, x.lo, x.hi)) continue;
          const e = t.effect, v = t.value;
          const au = e === 'atkUp' || e === 'atkDefUp', du = e === 'defUp' || e === 'atkDefUp';
          const ad = e === 'foeAtkDown' || e === 'foeAtkDefDown', dd = e === 'foeDefDown' || e === 'foeAtkDefDown';
          if (!side) {
            if (au) mAtkUp = join(mAtkUp, v); if (du) mDefUp = join(mDefUp, v);
            if (ad) fAtkDn = join(fAtkDn, v); if (dd) fDefDn = join(fDefDn, v);
            if (e === 'critUp') myCrit = join(myCrit, v);
            if (e === 'foeAtkZeroUnless') { const o = opp && opp[p]; if (!o || o.color !== t.color) foeZero = true; }
          } else {
            if (au) fAtkUp = join(fAtkUp, v); if (du) fDefUp = join(fDefUp, v);
            if (ad) mAtkDn = join(mAtkDn, v); if (dd) mDefDn = join(mDefDn, v);
            if (e === 'critUp') foeCrit = join(foeCrit, v);
            if (e === 'foeAtkZeroUnless') { const m = picks[p]; if (!m || m.color !== t.color) myZero = true; }
          }
        }
      }
      const myAtkMod = myZero ? 0 : mAtkUp / mAtkDn, foeAtkMod = foeZero ? 0 : fAtkUp / fAtkDn;
      const atkNow = baseA * myAtkMod, defNow = baseD * mDefUp / mDefDn;
      const fAtkNow = foeA * foeAtkMod, fDefNow = foeD * fDefUp / fDefDn;
      const onFoe = fDefDn / fDefUp, onMe = mDefDn / mDefUp; // 防禦增減反映成傷害倍率
      let pDealt = 0, pTaken = 0, pHeal = 0;
      const burst = (atStart) => {
        let out = 0, inn = 0, myHeal = 0, theirHeal = 0;
        for (let k = 0; k < mine.length; k++) {
          const x = mine[k], t = x.t;
          if (DURING[t.trigger] || !firesAt(t.trigger, p, atStart, x.i, x.lo, x.hi)) continue;
          if (t.effect === 'damagePctAtk') out += myCard[x.i] * myAtkMod * t.value / 100 * onFoe;
          else if (t.effect === 'healPctMaxHp') myHeal += baseD * t.value / 100;
        }
        for (let k = 0; k < theirs.length; k++) {
          const x = theirs[k], t = x.t;
          if (DURING[t.trigger] || !firesAt(t.trigger, p, atStart, x.i, x.lo, x.hi)) continue;
          if (t.effect === 'damagePctAtk') inn += foeCard[x.i] * foeAtkMod * t.value / 100 * onMe;
          else if (t.effect === 'healPctMaxHp') theirHeal += foeD * t.value / 100;
        }
        dealt += out; pDealt += out; foeHp -= out;
        taken += inn; pTaken += inn; hp -= inn; if (hp < minHp) minHp = hp;
        if (myHeal && hp > 0) { const g = Math.min(myHeal, baseD - hp); if (g > 0) { hp += g; healed += g; pHeal += g; } }
        if (theirHeal && foeHp > 0) foeHp = Math.min(foeD, foeHp + theirHeal);
      };
      burst(true);
      const nd = atkNow * onFoe / N * (exact + 0.5 * near) * 1;
      const nt = fAtkNow * onMe / N * (exact + near + 5 * brk * foeCrit);
      dealt += nd; pDealt += nd; foeHp -= nd;
      taken += nt; pTaken += nt; hp -= nt; if (hp < minHp) minHp = hp;
      burst(false);
      if (phases) phases.push({ atk: atkNow, def: defNow, foeAtk: fAtkNow, foeDef: fDefNow, dealt: pDealt, taken: pTaken, heal: pHeal, hp, foeHp });
    }
    return {
      baseAtk: baseA, baseDef: baseD, foeBaseAtk: foeA, foeBaseDef: foeD, advCount, colorKinds: kinds.size, slots,
      dealt, dealtPct: foeD > 0 ? dealt / foeD * 100 : 0, taken, healed, hp, hpPct: baseD > 0 ? hp / baseD * 100 : 0, minHp, foeHp,
      lost: foeD - foeHp, lostPct: foeD > 0 ? (foeD - foeHp) / foeD * 100 : 0, // 對手實際少掉的血（超過 100% 也照算）
      phases,
    };
  }

  /* ---------------------------------------------------------------- 挑卡與排列 */
  /* 排法的名次：[第幾級, 依序要比的數字...]，大的好。opts.priority：
   *   'hp' ＝打贏（扣血滿 100%）之後優先保血：能打贏的比剩血 %（照畫面顯示的小數一位，差不到 0.1% 當一樣），剩血一樣比扣血
   *   'dmg'（預設）＝扣血越多越好，扣血一樣比剩血
   * 打不贏的排法兩種都比扣血。沒活下來或剩血低於 minHp 的排最後，比剩血 */
  function rankOf(r, opts) {
    if (!(r.hp > 0 && r.hpPct >= num(opts.minHp) - 1e-9)) return [0, r.hp, r.lost, 0];
    if (opts.priority !== 'hp') return [1, r.lost, r.hp, 0];
    return r.lostPct >= 100 - 1e-9 ? [2, Math.round(r.hpPct * 10), r.lost, r.hp] : [1, r.lost, r.hp, 0];
  }
  function cmpRank(a, b) { for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; if (d > 1e-6) return 1; if (d < -1e-6) return -1; } return 0; }
  const betterThan = (a, b, opts) => !b || cmpRank(rankOf(a, opts), rankOf(b, opts)) > 0;
  // 取捨線：沒有另一組「扣血和剩血都更好」的編組
  function pushFront(front, e) {
    for (let i = 0; i < front.length; i++) { const f = front[i]; if (f.lost >= e.lost - 1e-6 && f.hpPct >= e.hpPct - 1e-9) return; }
    for (let i = front.length - 1; i >= 0; i--) { const f = front[i]; if (e.lost >= f.lost - 1e-6 && e.hpPct >= f.hpPct - 1e-9) front.splice(i, 1); }
    front.push(e);
  }

  /* ---------------------------------------------------------------- 自動配特性與範圍
   * 卡片可以帶：auto: true（空的特性格由這裡決定裝什麼）、slots（特性格數）、traits（指定一定要帶的）、
   *             flex: { rl, rr }（範圍也由這裡決定，0～上限；沒有 flex 就用卡片自己的 rl／rr）
   * opts.auto ＝ { traits: [可以裝的特性名稱], dup（同一張能不能裝兩個同名的）, timeMs, starts }
   * 「挑哪些卡、放第幾格、裝什麼特性、範圍多少」一起做爬山搜尋（多起點）。不保證最佳。 */
  const MAX_SLOTS = 3;
  const traitBase = (n) => String(n).replace(/ (II|III)$/, '');
  const needsAuto = (c) => !!(c.auto && (Math.min(MAX_SLOTS, c.slots | 0) > (c.traits || []).length || c.flex));

  function optimizeAuto(options, opp, opts, filled, nCards) {
    const A = opts.auto, minHpPct = num(opts.minHp);
    const names = (A.traits || []).filter((n) => opts.catalog && opts.catalog[n]);
    const simOpts = Object.assign({}, opts, { detail: false });
    const now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
    const deadline = now() + (A.timeMs || 4000), maxStarts = A.starts || 40;
    let best = null, tried = 0; const front = [];
    const freeOf = (c) => (c.auto ? Math.max(0, Math.min(MAX_SLOTS, c.slots | 0) - (c.traits || []).length) : 0);
    const flexOf = (c) => (c.auto && c.flex ? c.flex : null);

    // 一格的狀態：{ o（選項）, tr（自由格裝的特性，'' ＝不裝）, rl, rr, pick（模擬器要的樣子） }
    function make(o, tr, rl, rr) {
      const c = o.card, f = flexOf(c), n = freeOf(c);
      const list = [];
      const used = new Set((c.traits || []).map(traitBase));
      for (let j = 0; j < n; j++) {
        let t = (tr && tr[j]) || '';
        if (t && !A.dup) { if (used.has(traitBase(t))) t = ''; else used.add(traitBase(t)); }
        list.push(t);
      }
      const l = f ? Math.min(f.rl | 0, rl === undefined ? f.rl | 0 : rl) : c.rl | 0, r = f ? Math.min(f.rr | 0, rr === undefined ? f.rr | 0 : rr) : c.rr | 0;
      const card = c.auto ? Object.assign({}, c, { traits: (c.traits || []).concat(list.filter(Boolean)), rl: l, rr: r }) : c;
      return { o, tr: list, rl: l, rr: r, pick: { card, color: o.color } };
    }
    const toPicks = (st) => st.map((e) => (e ? e.pick : null));
    function evaluate(st) {
      const picks = toPicks(st);
      const r = simulate(picks, opp, simOpts); tried++;
      const e = { lost: r.lost, lostPct: r.lostPct, hp: r.hp, hpPct: r.hpPct, picks: null };
      let keep = false;
      if (betterThan(r, best, opts)) { best = e; keep = true; }
      const n = front.length; pushFront(front, e);
      if (keep || front.indexOf(e) >= 0 || front.length !== n) e.picks = picks.slice();
      return r;
    }
    // 分數是一串依序比大小的數字。目標輪流偏重最後的判定、扣血、剩血，讓取捨線兩端都找得到
    const scorers = [
      (r) => rankOf(r, opts), // 和最後的判定一樣
      (r) => [r.hp > 0 ? 1 : 0, r.lostPct + 3 * r.hpPct, r.hp, 0],
      (r) => [0, r.hp, r.lost, 0],
    ];
    let score = scorers[0];
    const val = (st) => score(evaluate(st));
    const cmp = cmpRank;
    const better = (a, b) => cmp(a, b) > 0;

    // 某一格所有「只改一個地方」的變化：換一個特性、改左或右範圍
    function tweaks(e) {
      const out = [];
      for (let j = 0; j < e.tr.length; j++) {
        for (let k = -1; k < names.length; k++) {
          const t = k < 0 ? '' : names[k];
          if (t === e.tr[j]) continue;
          if (t && !A.dup) {
            const b = traitBase(t);
            if ((e.o.card.traits || []).some((x) => traitBase(x) === b) || e.tr.some((x, i) => i !== j && x && traitBase(x) === b)) continue;
          }
          const tr = e.tr.slice(); tr[j] = t; out.push(make(e.o, tr, e.rl, e.rr));
        }
      }
      const f = flexOf(e.o.card);
      if (f) {
        for (let l = 0; l <= (f.rl | 0); l++) if (l !== e.rl) out.push(make(e.o, e.tr, l, e.rr));
        for (let r = 0; r <= (f.rr | 0); r++) if (r !== e.rr) out.push(make(e.o, e.tr, e.rl, r));
      }
      return out;
    }
    // 只調指定幾格的特性和範圍，直到沒有進步。回傳目前分數（st 會被改）
    function refit(st, positions, cur) {
      let moved = true, guard = 0;
      while (moved && guard++ < 12 && now() < deadline) {
        moved = false;
        for (const a of positions) {
          if (!st[a]) continue;
          let bestE = null, bestS = cur;
          for (const e of tweaks(st[a])) { const x = st.slice(); x[a] = e; const v = val(x); if (better(v, bestS)) { bestS = v; bestE = e; } }
          if (bestE) { st[a] = bestE; cur = bestS; moved = true; }
        }
      }
      return cur;
    }
    const ALL = [0, 1, 2, 3, 4];
    function climb(st) {
      let cur = refit(st, ALL, val(st));
      for (let round = 0; round < 40 && now() < deadline; round++) {
        // 1) 換位置（換完把那兩格的特性重配）
        let move = null, moveS = cur;
        for (let a = 0; a < N; a++) for (let b = a + 1; b < N; b++) {
          if (!st[a] && !st[b]) continue;
          const x = st.slice(); [x[a], x[b]] = [x[b], x[a]];
          const v = refit(x, [a, b], val(x));
          if (better(v, moveS)) { moveS = v; move = x; }
        }
        if (move) { st = move; cur = refit(st, ALL, moveS); continue; }
        // 2) 換一張卡：先沿用原本的特性粗篩，前幾名再重配特性
        const rough = [];
        for (let a = 0; a < N; a++) {
          if (!st[a]) continue;
          const used = new Set(st.filter((e, i) => e && i !== a).map((e) => e.o.key));
          for (const o of options) {
            if (o === st[a].o || used.has(o.key)) continue;
            const x = st.slice(); x[a] = make(o, st[a].tr);
            rough.push({ x, a, v: val(x) });
          }
          if (now() >= deadline) break;
        }
        rough.sort((p, q) => cmp(q.v, p.v));
        for (const c of rough.slice(0, 14)) { const v = refit(c.x, [c.a], c.v); if (better(v, moveS)) { moveS = v; move = c.x; } }
        if (move) { st = move; cur = refit(st, ALL, moveS); continue; }
        // 3) 兩格同時改（單獨改任何一格都沒進步，但一起改可能有，例如一張加攻、一張補血）
        const lists = st.map((e) => (e ? tweaks(e) : []));
        pair: for (let a = 0; a < N; a++) for (let b = a + 1; b < N; b++) {
          for (const ea of lists[a]) {
            if (now() >= deadline) break pair;
            for (const eb of lists[b]) {
              const x = st.slice(); x[a] = ea; x[b] = eb;
              const v = val(x);
              if (better(v, cur)) { move = x; moveS = v; break pair; }
            }
          }
        }
        if (!move) break;
        st = move; cur = refit(st, ALL, moveS);
      }
      return cur;
    }

    let seed = 12345; const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
    const strength = (o) => num(o.card.atk) + num(o.card.def);
    const sorted = options.slice().sort((a, b) => strength(b) - strength(a));
    const start = (list) => {
      const a = [], u = new Set();
      for (const o of list) if (a.length < filled && !u.has(o.key)) { a.push(make(o)); u.add(o.key); }
      while (a.length < N) a.push(null);
      return a;
    };
    let starts = 0;
    while (starts < maxStarts && (starts < scorers.length || now() < deadline)) {
      score = scorers[starts % scorers.length];
      let st;
      if (starts < scorers.length) st = start(sorted);
      else { const sh = options.slice(); for (let i = sh.length - 1; i > 0; i--) { const j = rnd(i + 1); [sh[i], sh[j]] = [sh[j], sh[i]]; } st = start(sh); for (let i = N - 1; i > 0; i--) { const j = rnd(i + 1); [st[i], st[j]] = [st[j], st[i]]; } } // 位置也打散（卡不到五張時空格在哪很重要）
      climb(st); starts++;
    }

    // 配置瘦身：拿掉不影響結果的特性、把用不到的範圍收回來 →「最少需要這樣」
    function trim(entry) {
      if (!entry || !entry.picks) return entry;
      const picks = entry.picks.slice();
      const base = simulate(picks, opp, simOpts);
      const same = () => { const r = simulate(picks, opp, simOpts); tried++; return r.lost >= base.lost - 1e-6 && r.hp >= base.hp - 1e-6; };
      for (let a = 0; a < N; a++) {
        if (!picks[a] || !picks[a].card.auto) continue;
        const orig = options.find((o) => o.card.id === picks[a].card.id && o.color === picks[a].color);
        const locked = ((orig && orig.card.traits) || []).length;
        const apply = (patch) => { const old = picks[a]; picks[a] = { color: old.color, card: Object.assign({}, old.card, patch) }; if (same()) return true; picks[a] = old; return false; };
        for (let j = picks[a].card.traits.length - 1; j >= locked; j--) { const t = picks[a].card.traits.slice(); t.splice(j, 1); apply({ traits: t }); }
        if (picks[a].card.flex) for (const k of ['rl', 'rr']) while (picks[a].card[k] > 0 && apply({ [k]: picks[a].card[k] - 1 })) { /* 一直收到會變差為止 */ }
      }
      const r = simulate(picks, opp, simOpts);
      return { lost: r.lost, lostPct: r.lostPct, hp: r.hp, hpPct: r.hpPct, picks };
    }
    const trimmed = new Map();
    const t = (e) => { if (e && !trimmed.has(e)) trimmed.set(e, trim(e)); return e ? trimmed.get(e) : e; };
    return finish(t(best), front.filter((e) => e.picks).map(t), opp, opts, { exact: false, auto: true, tried, starts, cards: nCards });
  }

  /* pool: [{ id, name, recipe, colors: [..], atk, def, rl, rr, traits, on }]
     opts 除了 simulate 的，再加 { priority（'dmg'｜'hp'，見 rankOf）, minHp（剩血至少 %）, unique（同一配方只放一張）, limit（窮舉上限） }
     回傳 { best, front（取捨線，扣血多到少）, exact（有沒有把所有排法算完）, tried, cards } */
  function optimize(pool, opp, opts) {
    opts = opts || {};
    const cards = (pool || []).filter((c) => c && c.on !== false && (num(c.atk) > 0 || num(c.def) > 0));
    const minHpPct = num(opts.minHp);
    const key = cards.map((c, i) => (opts.unique === false ? 'c' + i : 'r:' + ((c.recipe || c.name || '').trim() || 'c' + i)));
    // 每個「這張卡用這個顏色」是一個選項
    const options = [];
    cards.forEach((c, i) => { const cs = (c.colors || []).filter(isColor); (cs.length ? [...new Set(cs)] : [-1]).forEach((color) => options.push({ card: c, color, ci: i, key: key[i] })); });
    const groups = new Set(key).size;
    const filled = Math.min(N, groups);
    // 有卡片要自動配特性／範圍時，改用聯合搜尋
    if (opts.auto && options.some((o) => needsAuto(o.card))) return optimizeAuto(options, opp, opts, filled, cards.length);
    // 估計窮舉量
    let perms = 1; for (let k = 0; k < filled; k++) perms *= Math.max(1, groups - k);
    for (let k = groups; k < N; k++) perms *= k + 1; // 卡不夠時空格擺哪裡
    const avg = options.length / Math.max(1, groups);
    const estimate = perms * Math.pow(avg, filled);
    const limit = opts.limit || 800000;
    const simOpts = Object.assign({}, opts, { detail: false });
    let best = null, tried = 0; const front = [];
    const consider = (picks) => {
      const r = simulate(picks, opp, simOpts); tried++;
      const e = { lost: r.lost, lostPct: r.lostPct, hp: r.hp, hpPct: r.hpPct, picks: null };
      let keep = false;
      if (betterThan(r, best, opts)) { best = e; keep = true; }
      const n = front.length; pushFront(front, e);
      if (keep || front.indexOf(e) >= 0 || front.length !== n) e.picks = picks.slice();
      return r;
    };
    const exact = estimate <= limit;
    if (exact) {
      const picks = [null, null, null, null, null], used = new Set(); let empties = N - filled;
      (function rec(pos) {
        if (pos === N) { consider(picks); return; }
        if (empties > 0) { empties--; picks[pos] = null; rec(pos + 1); empties++; }
        if (N - pos > empties) {
          for (const o of options) {
            if (used.has(o.key)) continue;
            used.add(o.key); picks[pos] = { card: o.card, color: o.color }; rec(pos + 1); used.delete(o.key); picks[pos] = null;
          }
        }
      })(0);
    } else {
      // 卡太多：從很多個起點做「換一張、換顏色、換位置」的爬山。不保證最好
      let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
      const toPicks = (arr) => arr.map((o) => (o ? { card: o.card, color: o.color } : null));
      const strength = (o) => num(o.card.atk) + num(o.card.def);
      const sorted = options.slice().sort((a, b) => strength(b) - strength(a));
      const starts = [];
      { const a = [], u = new Set(); for (const o of sorted) { if (a.length < filled && !u.has(o.key)) { a.push(o); u.add(o.key); } } while (a.length < N) a.push(null); starts.push(a); }
      for (let s = 0; s < 60; s++) {
        const a = [], u = new Set(); let guard = 0;
        while (a.length < filled && guard++ < 1000) { const o = options[rnd(options.length)]; if (!u.has(o.key)) { a.push(o); u.add(o.key); } }
        while (a.length < N) a.push(null); starts.push(a);
      }
      // 目標輪流偏重扣血或剩血，讓取捨線兩端都找得到
      const scorers = [
        (r) => rankOf(r, opts),
        (r) => [0, r.lostPct + Math.max(r.hpPct, -100), 0, 0],
        (r) => [0, r.hp, 0, 0],
      ];
      starts.forEach((start, si) => {
        const score = scorers[si === 0 ? 0 : si % scorers.length];
        let cur = start.slice(), curScore = score(consider(toPicks(cur))), moved = true, rounds = 0;
        while (moved && rounds++ < 30) {
          moved = false;
          const neighbours = [];
          for (let a = 0; a < N; a++) for (let b = a + 1; b < N; b++) { const x = cur.slice(); [x[a], x[b]] = [x[b], x[a]]; neighbours.push(x); }
          for (let a = 0; a < N; a++) {
            if (!cur[a]) continue;
            const used = new Set(cur.filter((o, i) => o && i !== a).map((o) => o.key));
            for (const o of options) if (o !== cur[a] && !used.has(o.key)) { const x = cur.slice(); x[a] = o; neighbours.push(x); }
          }
          let bestN = null, bestS = curScore;
          for (const x of neighbours) { const s = score(consider(toPicks(x))); if (cmpRank(s, bestS) > 0) { bestS = s; bestN = x; } }
          if (bestN) { cur = bestN; curScore = bestS; moved = true; }
        }
      });
    }
    return finish(best, front.filter((e) => e.picks), opp, opts, { exact, tried, cards: cards.length });
  }
  // 整理回傳值。raw＝可以跨執行緒傳送的原始挑法（另一邊再呼叫一次 finish 就得到完整結果）
  function finish(best, front, opp, opts, extra) {
    const minHpPct = num(opts.minHp);
    front.sort((a, b) => b.lost - a.lost);
    const detail = (e) => (e && e.picks ? Object.assign(simulate(e.picks, opp, Object.assign({}, opts, { detail: true })), { picks: e.picks }) : null);
    const b = detail(best);
    return Object.assign({}, extra, { best: b, feasible: !!b && b.hp > 0 && b.hpPct >= minHpPct - 1e-9, front, detail, raw: { best, front, extra } });
  }

  /* ---------------------------------------------------------------- 儲存的編組（資料處理；介面在 app.template.html）
   * 對手整組：{ id, name, level, opp: [五格 { color, atk, def, rl, rr, traits }], t }
   * 自己的編組：{ id, name, slots: [五個卡片或 null], t }，卡片 { name, recipe, colors: [做成的顏色], atk, def, rl, rr, traits, craft?, slots?, assumed? }
   * 批次求解也會讀對手清單：欄位可以加，不要改名或改語意。 */
  const copy = (v) => JSON.parse(JSON.stringify(v));
  let idSeq = 0;
  const newId = (prefix) => prefix + Date.now().toString(36) + (idSeq++).toString(36) + Math.random().toString(36).slice(2, 6);
  const normOpp = (list) => [0, 1, 2, 3, 4].map((i) => {
    const x = Object.assign({ color: -1, atk: '', def: '', rl: 0, rr: 0 }, (Array.isArray(list) && list[i]) || {});
    x.traits = Array.isArray(x.traits) ? x.traits.slice() : [];
    return x;
  });
  const oppEmpty = (opp) => normOpp(opp).every((o) => !isColor(o.color) && o.atk === '' && o.def === '' && !o.rl && !o.rr && !o.traits.length);
  // 兩份對手內容一不一樣（含難度等級）
  const oppSig = (level, opp) => JSON.stringify([+level || 0, normOpp(opp).map((o) => [o.color, o.atk, o.def, o.rl | 0, o.rr | 0, o.traits])]);
  function normTeams(list, prefix, fix) {
    const seen = new Set();
    return (Array.isArray(list) ? list : []).filter((t) => t && typeof t === 'object').map((t) => {
      const x = Object.assign({ name: '', t: 0 }, t);
      if (!x.id || seen.has(x.id)) x.id = newId(prefix); // 缺 id 或重複：補一個，資料不丟
      seen.add(x.id); x.name = String(x.name || '').trim() || '未命名';
      return fix(x);
    });
  }
  const normOppTeams = (list) => normTeams(list, 'o', (x) => { x.level = +x.level || 0; x.opp = normOpp(x.opp); return x; });
  function normTeamCard(c) {
    if (!c || typeof c !== 'object') return null;
    const x = Object.assign({ name: '', recipe: '', atk: 0, def: 0 }, c);
    x.colors = (Array.isArray(x.colors) ? x.colors : []).filter(isColor);
    x.traits = Array.isArray(x.traits) ? x.traits.slice() : [];
    x.atk = num(x.atk); x.def = num(x.def); x.rl = x.rl | 0; x.rr = x.rr | 0;
    return x;
  }
  const normSlots = (list) => [0, 1, 2, 3, 4].map((i) => normTeamCard(Array.isArray(list) ? list[i] : null));
  const normMyTeams = (list) => normTeams(list, 'm', (x) => { x.slots = normSlots(x.slots); return x; });
  // 推薦裡的一張卡（或任何候選卡）→ 存進編組的內容：只留看得到、模擬用得到的欄位，和原本的卡脫鉤
  function snapshotCard(card, color) {
    if (!card) return null;
    const x = { name: card.name || '', recipe: card.recipe || '', colors: isColor(color) ? [color] : [], atk: num(card.atk), def: num(card.def), rl: card.rl | 0, rr: card.rr | 0, traits: copy(card.traits || []) };
    if (card.craft) x.craft = copy(card.craft);
    if (card.assumed) x.assumed = true;
    if (card.slots !== undefined && card.slots !== '') x.slots = card.slots;
    return x;
  }
  const teamPicks = (slots) => normSlots(slots).map((c) => (c ? { card: c, color: c.colors.length ? c.colors[0] : -1 } : null));
  // 在製卡結果裡找回同一張（名次可能變了，比內容）。回傳第幾個，找不到 -1
  function findCraft(cands, ref) {
    if (!Array.isArray(cands) || !ref) return -1;
    const same = (c) => !!c && ['color', 'atk', 'def', 'slots', 'rl', 'rr'].every((k) => c[k] === ref[k]);
    return same(cands[ref.k]) ? ref.k : cands.findIndex(same);
  }
  function uniqueName(list, base, exceptId) {
    const used = new Set(list.filter((t) => t.id !== exceptId).map((t) => t.name));
    let name = base;
    for (let k = 2; used.has(name); k++) name = base + ' (' + k + ')';
    return name;
  }
  /* 匯入時合併兩份清單：現有的一組都不丟。同 id 同內容＝同一組（名稱照現在的）；同 id 但內容不同＝兩組都留（匯入那份換 id）；
   * 名稱撞到別組就加編號。同一份檔案匯入兩次不會多出東西。回傳 { list, map: { 匯入檔裡的 id: 合併後的 id } } */
  function mergeTeams(current, incoming, prefix) {
    const list = current.slice(), map = {};
    const body = (t) => JSON.stringify([t.level, t.opp, t.slots]);
    // 之前匯入時改過名的（「甲（匯入）」「甲 (2)」）也認得出來
    const sameName = (a, b) => a === b || a.startsWith(b + '（匯入）') || a.startsWith(b + ' (');
    for (const t of incoming) {
      const old = list.find((x) => x.id === t.id);
      const twin = old && body(old) === body(t) ? old : list.find((x) => body(x) === body(t) && sameName(x.name, t.name));
      if (twin) { map[t.id] = twin.id; continue; }
      const x = Object.assign({}, t);
      if (old) x.id = newId(prefix);
      x.name = uniqueName(list, old && old.name === x.name ? x.name + '（匯入）' : x.name);
      list.push(x); map[t.id] = x.id;
    }
    return { list, map };
  }
  // 匯入「全部資料」時的編組部分：匯入檔有的欄位照匯入檔（沒有的照現在的），儲存的編組和現有的合併
  function mergeDeck(current, incoming) {
    const out = Object.assign({}, current, incoming);
    const o = mergeTeams(normOppTeams(current.oppTeams), normOppTeams(incoming.oppTeams), 'o');
    const m = mergeTeams(normMyTeams(current.myTeams), normMyTeams(incoming.myTeams), 'm');
    out.oppTeams = o.list; out.myTeams = m.list;
    out.oppId = 'opp' in incoming ? o.map[incoming.oppId] || '' : current.oppId || '';
    out.myId = m.map[incoming.myId] || current.myId || '';
    out.myVs = 'myVs' in incoming ? o.map[incoming.myVs] || (incoming.myVs === '*tpl' ? '*tpl' : '') : current.myVs || '';
    out.oppBak = current.oppBak || {}; out.myBak = current.myBak || {}; out.trash = current.trash || [];
    out.oppBakLive = ''; out.myBakLive = '';
    return out;
  }

  return {
    BEATS, ADV, EMPTY, SLOTS: N, advantage, difficulty, window5, resolveTraits, simulate, optimize, finish, rankOf, traitBase,
    newId, normOpp, oppEmpty, oppSig, normOppTeams, normMyTeams, normSlots, snapshotCard, teamPicks, findCraft, uniqueName, mergeTeams, mergeDeck,
  };
});
