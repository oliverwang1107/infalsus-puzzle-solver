/* 編組（CONNECT）推薦：模擬五個階段的戰鬥，挑卡、排順序，讓對手扣最多血、自己剩最多血。
 *
 * 已用遊戲截圖驗證（notes_deck.md）：
 *   - 我方總攻（防）＝ Σ(卡 × 顏色克制 1.25) × (1＋每種顏色 5%) × (1＋難度等級×1%)；空格算 100／100。
 *   - 加成「+X%」＝總值 × (1＋X)；削弱「下降 X%」＝對手數值 ÷ (1＋X)。
 *   - 削對手防禦會讓我的傷害 × (1＋X)（由傷害飄字反推）。
 *   - 攻擊類特性的「目前攻擊力」是發動那一方**整隊**目前的總攻（含當下的加攻減攻），不是那一張卡的攻。
 *     2026-11-27 用一場 EVO 6 的結算畫面驗證：特性傷害、回復、第 1 階段四個數值、對手音符下限都對到個位（test/deck_boss.test.js）。
 *     之前記的「單卡攻」是錯的。
 *   - 兩邊的規則對稱（使用者確認；戰鬥截圖吻合）：對手空格也算 100／100、對手剋我方時它那張也 ×1.25、
 *     防禦的增減兩邊都反映在承受的傷害上、特性的算法相同。只有難度倍率和色彩加成是我方才有（截圖上對手總值就是直接相加），
 *     NEAR／BREAK 是玩家打歌的準度。
 * 還是假設（之後實測可能要改）：
 *   - 血量上限＝戰鬥開始時（沒有任何特性時）的總防。
 *   - 同一階段多個加成預設「加算」（可改乘算）。
 *   - 特性傷害受對手防禦增減影響（上面那場結算也吻合）。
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
  // 發動時機：DURING＝持續型（這個階段有沒有生效），其餘是瞬間型（階段開始或結束的那一刻發動一次）
  const DURING = { inPhase: 1, outPhase: 1, inRange: 1, outRange: 1 };
  const TRIGGERS = ['phaseStart', 'phaseEnd', 'phaseStartOrEnd', 'inPhase', 'outPhase', 'rangeEnter', 'rangeExit', 'rangePhaseStart', 'rangePhaseEnd', 'inRange', 'outRange'];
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

  /* ---------------------------------------------------------------- 技能（特性）
   * 一個技能＝發動時機（trigger）＋一串效果（effects）。每個效果：
   *   { target: 'self'（自己方）|'foe'（對手方）, kind, value（%）, times（次數，預設 1）, color（條件：zeroAtkUnless 的「除外」顏色） }
   * kind：
   *   atkUp／defUp       總攻擊力／總防禦力 +X%（持續型；作用在自己方）
   *   atkDown／defDown   攻擊力／防禦力下降 X%＝÷(1+X)（持續型；作用在對手方是「削弱」，作用在自己方是「自身的○○下降」）
   *                      ※ 削弱對手的 ÷(1+X) 是從截圖反推的；「自身下降」照同一個算法是假設，還沒有截圖驗證
   *   damage             造成「這張卡目前攻擊力」X% 的傷害，times 次（瞬間型；作用在對手方）
   *   heal               回復最大 HP 的 X%，times 次（瞬間型；自己方；HP 已經 ≤ 0（破損）就回不了）
   *   critUp             暴擊傷害 +X%（持續型；只有對手的能算：放大「你打出 BREAK 時受到的 5 倍傷害」——依據是維基，還沒實戰驗證）
   *   zeroAtkUnless      對手方此階段的卡不是指定顏色，總攻擊力歸零（持續型；作用在對手方）
   * 除此之外的組合（例如瞬間型的加攻、持續型的造成傷害、我方的暴擊）遊戲規則不清楚，模擬不了：不會默默當作沒有，
   * simulate 會在 ignored 裡回報，介面要擋下或標「不可信」（見 skillProblems）。
   * 舊格式照樣讀：名稱（查 catalog）、自訂 { trigger, effect, value, color }（effect 是舊的十種之一）。 */
  const LEGACY = {
    damagePctAtk: [['foe', 'damage']], healPctMaxHp: [['self', 'heal']],
    foeAtkDefDown: [['foe', 'atkDown'], ['foe', 'defDown']], foeDefDown: [['foe', 'defDown']], foeAtkDown: [['foe', 'atkDown']],
    atkDefUp: [['self', 'atkUp'], ['self', 'defUp']], atkUp: [['self', 'atkUp']], defUp: [['self', 'defUp']],
    critUp: [['self', 'critUp']], foeAtkZeroUnless: [['foe', 'zeroAtkUnless']],
  };
  const KINDS = ['atkUp', 'defUp', 'atkDown', 'defDown', 'damage', 'heal', 'critUp', 'zeroAtkUnless'];
  // 技能 → { trigger, effects: [...] }；名稱查不到或格式不對回傳 null
  function normSkill(t, catalog) {
    const d = typeof t === 'string' ? (catalog && catalog[t]) : t;
    if (!d || !d.trigger) return null;
    if (Array.isArray(d.effects)) {
      const effects = d.effects.filter((e) => e && e.kind).map((e) => ({ target: e.target === 'self' ? 'self' : 'foe', kind: e.kind, value: num(e.value), times: Math.max(1, Math.floor(+e.times) || 1), color: e.color }));
      return { trigger: d.trigger, effects };
    }
    if (!d.effect) return null;
    const m = LEGACY[d.effect];
    if (!m) return { trigger: d.trigger, effects: [{ target: 'foe', kind: 'unknown:' + d.effect, value: num(d.value), times: 1, color: d.color }] };
    return { trigger: d.trigger, effects: m.map(([target, kind]) => ({ target, kind, value: num(d.value), times: 1, color: d.color })) };
  }
  // 這個效果模擬得了嗎（side：'me'＝我方的卡、'foe'＝對手的卡）。回傳 '' 或「為什麼不行」
  function effectProblem(trigger, e, side) {
    if (TRIGGERS.indexOf(trigger) < 0) return '不認得的發動時機';
    if (KINDS.indexOf(e.kind) < 0) return '不認得的效果';
    const during = !!DURING[trigger];
    if (e.kind === 'damage' || e.kind === 'heal') {
      if (during) return '持續型的時機不能造成傷害／回復（不知道多久發動一次）';
      if (e.kind === 'damage' && e.target !== 'foe') return '傷害只能打對手方';
      if (e.kind === 'heal' && e.target !== 'self') return '回復只能回自己方';
      return '';
    }
    if (!during) return '瞬間型的時機不能加減攻防、暴擊或歸零（不知道效果持續多久）';
    if ((e.kind === 'atkUp' || e.kind === 'defUp') && e.target !== 'self') return '加攻／加防只能加在自己方';
    if (e.kind === 'zeroAtkUnless' && e.target !== 'foe') return '歸零只能作用在對手方'; // 除外的顏色沒指定（舊的自訂可能是 -1）照舊：對手的卡不是那個顏色就歸零
    if (e.kind === 'critUp' && (e.target !== 'self' || side !== 'foe')) return '暴擊傷害只能算對手的（我方的暴擊沒有規則可算）';
    return '';
  }
  // 一張卡（或一整側）的技能裡有哪些模擬不了：[{ skill（原本的寫法）, problem }]。名稱查不到也算
  function skillProblems(traits, catalog, side) {
    const out = [];
    for (const t of traits || []) {
      const s = normSkill(t, catalog);
      if (!s) { out.push({ skill: t, problem: typeof t === 'string' ? '找不到這個技能' : '格式不對' }); continue; }
      if (!s.effects.length) { out.push({ skill: t, problem: '沒有效果' }); continue; }
      for (const e of s.effects) { const p = effectProblem(s.trigger, e, side); if (p) { out.push({ skill: t, problem: p }); break; } }
    }
    return out;
  }
  // 舊介面：特性 → 舊的單一效果格式（只有舊格式寫得出來的才有）。新程式請用 normSkill
  function resolveTraits(list, catalog) {
    const out = [];
    for (const t of list || []) {
      const d = typeof t === 'string' ? (catalog && catalog[t]) : t;
      if (d && d.trigger && d.effect) out.push({ trigger: d.trigger, effect: d.effect, value: num(d.value), color: d.color });
    }
    return out;
  }
  // 名稱 → 技能的快取（同一份 catalog 重複算很多次）
  const normCache = new WeakMap();
  function skillOf(t, catalog) {
    if (typeof t !== 'string' || !catalog) return normSkill(t, catalog);
    let m = normCache.get(catalog); if (!m) { m = new Map(); normCache.set(catalog, m); }
    if (!m.has(t)) m.set(t, normSkill(t, catalog));
    return m.get(t);
  }
  // 一側五張卡攤平成技能清單：每個帶著位置與涵蓋範圍；模擬不了的效果拿掉、記在 bad（計數）
  function flatten(cards, catalog, side, bad) {
    const list = [];
    cards.forEach((c, i) => {
      if (!c) return;
      const [lo, hi] = window5(i, c.rl, c.rr);
      for (const t of c.traits || []) {
        const s = skillOf(t, catalog);
        if (!s) { bad.n++; continue; }
        // 這個技能在這一側模擬得了的效果（快取在技能上；名稱的技能整場共用同一個物件）
        const key = side === 'me' ? '_me' : '_foe';
        if (!s[key]) { const ok = s.effects.filter((e) => !effectProblem(s.trigger, e, side)); s[key] = { ok, bad: s.effects.length - ok.length }; }
        bad.n += s[key].bad;
        if (s[key].ok.length) list.push({ trigger: s.trigger, during: !!DURING[s.trigger], effects: s[key].ok, i, lo, hi });
      }
    });
    return list;
  }

  /* picks[i] ＝ null（空欄）或 { card, color }；opp[i] ＝ { color, atk, def, rl, rr, traits }
     opts: { level, colorPct（每種顏色 +%，預設 5）, near, brk（NEAR／BREAK 比例 %）, stack: 'add'|'mul', catalog, detail }
     戰鬥照事件順序（每個階段）：
       1. 這個階段持續中的效果 → 兩邊的攻防倍率、暴擊、歸零
       2. 階段開始時的瞬間效果：兩邊的傷害全部先算，再回血（HP > 0 才回得了；「同一瞬間先傷害後回血」是假設）
       3. 一般攻擊（音符）：我方打對手、對手打我方
       4. 階段結束時的瞬間效果（同 2）
     狀態：兩邊的 HP（我方上限＝沒有特性時的總防，對手＝對手總防）；HP ≤ 0＝破損（回血無效）。
     回傳的 ignored＞0 表示有技能模擬不了（沒算進去），結果不可信。 */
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
    const slots = [];
    let baseA = 0, baseD = 0, foeA = 0, foeD = 0;
    for (let i = 0; i < N; i++) {
      const p = picks[i], o = (opp && opp[i]) || {};
      const a = (p ? num(p.card.atk) : EMPTY) * myAdv[i], d = (p ? num(p.card.def) : EMPTY) * myAdv[i];
      baseA += a; baseD += d;
      const has = num(o.atk) > 0 || num(o.def) > 0; // 沒填數值＝空格，和我方一樣算 100／100
      foeA += (has ? num(o.atk) : EMPTY) * foeAdv[i]; foeD += (has ? num(o.def) : EMPTY) * foeAdv[i];
      slots.push({ card: p ? p.card : null, color: p ? p.color : -1, mult: myAdv[i], atk: a, def: d });
    }
    baseA *= K; baseD *= K;
    const bad = { n: 0 };
    const sides = [flatten(picks.map((p) => (p ? p.card : null)), opts.catalog, 'me', bad), flatten([0, 1, 2, 3, 4].map((i) => (opp && opp[i]) || null), opts.catalog, 'foe', bad)];
    const cardAt = [(p) => picks[p], (p) => opp && opp[p]]; // 第 p 階段在場上的卡（我方可能是空格）
    const brk = Math.min(1, num(opts.brk) / 100), near = Math.min(1 - brk, num(opts.near) / 100), exact = 1 - brk - near;
    const foeX = 1 + num(opts.foeExtra) / 100; // 保險：對手打我的傷害多算這麼多（音符和特性都算）
    // 狀態：0＝我方、1＝對手
    const st = { hp: [baseD, foeD], maxHp: [baseD, foeD] };
    let dealt = 0, taken = 0, healed = 0, minHp = baseD;
    const phases = opts.detail ? [] : null;

    const join = (acc, v) => (mul ? acc * (1 + v / 100) : acc + v / 100);
    for (let p = 0; p < N; p++) {
      // 1. 這個階段持續中的效果（兩邊照卡的順序、技能的順序、效果的順序疊上去）
      const m = [{ atkUp: 1, defUp: 1, atkDn: 1, defDn: 1, crit: 1, zero: false }, { atkUp: 1, defUp: 1, atkDn: 1, defDn: 1, crit: 1, zero: false }];
      for (let side = 0; side < 2; side++) {
        const list = sides[side];
        for (let k = 0; k < list.length; k++) {
          const x = list[k];
          if (!x.during || !activeDuring(x.trigger, p, x.i, x.lo, x.hi)) continue;
          for (const e of x.effects) {
            const tg = e.target === 'self' ? side : 1 - side, t = m[tg];
            if (e.kind === 'atkUp') t.atkUp = join(t.atkUp, e.value);
            else if (e.kind === 'defUp') t.defUp = join(t.defUp, e.value);
            else if (e.kind === 'atkDown') t.atkDn = join(t.atkDn, e.value);
            else if (e.kind === 'defDown') t.defDn = join(t.defDn, e.value);
            else if (e.kind === 'critUp') t.crit = join(t.crit, e.value);
            else if (e.kind === 'zeroAtkUnless') { const c = cardAt[tg](p); if (!c || c.color !== e.color) t.zero = true; }
          }
        }
      }
      const atkMod = [m[0].zero ? 0 : m[0].atkUp / m[0].atkDn, m[1].zero ? 0 : m[1].atkUp / m[1].atkDn];
      const atkNow = baseA * atkMod[0], defNow = baseD * m[0].defUp / m[0].defDn;
      const fAtkNow = foeA * atkMod[1], fDefNow = foeD * m[1].defUp / m[1].defDn;
      const onSide = [m[0].defDn / m[0].defUp, m[1].defDn / m[1].defUp]; // 防禦的增減反映成「打在這一方身上的傷害倍率」
      let pDealt = 0, pTaken = 0, pHeal = 0;
      // 2／4. 瞬間效果：先算兩邊的傷害，全部打完再回血（HP ≤ 0 回不了）
      const burst = (atStart) => {
        const dmg = [0, 0], heal = [0, 0]; // dmg[s]＝s 方「打出去」的、heal[s]＝s 方要回的
        for (let side = 0; side < 2; side++) {
          const list = sides[side];
          for (let k = 0; k < list.length; k++) {
            const x = list[k];
            if (x.during || !firesAt(x.trigger, p, atStart, x.i, x.lo, x.hi)) continue;
            for (const e of x.effects) {
              for (let r = 0; r < e.times; r++) {
                if (e.kind === 'damage') dmg[side] += (side ? fAtkNow : atkNow) * e.value / 100 * onSide[1 - side]; // 「目前攻擊力」＝整隊的
                else if (e.kind === 'heal') heal[side] += st.maxHp[side] * e.value / 100;
              }
            }
          }
        }
        dmg[1] *= foeX;
        dealt += dmg[0]; pDealt += dmg[0]; st.hp[1] -= dmg[0];
        taken += dmg[1]; pTaken += dmg[1]; st.hp[0] -= dmg[1]; if (st.hp[0] < minHp) minHp = st.hp[0];
        if (heal[0] && st.hp[0] > 0) { const g = Math.min(heal[0], st.maxHp[0] - st.hp[0]); if (g > 0) { st.hp[0] += g; healed += g; pHeal += g; } }
        if (heal[1] && st.hp[1] > 0) st.hp[1] = Math.min(st.maxHp[1], st.hp[1] + heal[1]);
      };
      burst(true);
      // 3. 一般攻擊（音符）：NEAR 打出一半、BREAK 打不出；對手打你：BREAK 是 5 倍（× 對手的暴擊傷害加成）
      const nd = atkNow * onSide[1] / N * (exact + 0.5 * near) * 1;
      const nt = fAtkNow * onSide[0] / N * (exact + near + 5 * brk * m[1].crit) * foeX;
      dealt += nd; pDealt += nd; st.hp[1] -= nd;
      taken += nt; pTaken += nt; st.hp[0] -= nt; if (st.hp[0] < minHp) minHp = st.hp[0];
      burst(false);
      if (phases) phases.push({ atk: atkNow, def: defNow, foeAtk: fAtkNow, foeDef: fDefNow, dealt: pDealt, taken: pTaken, heal: pHeal, hp: st.hp[0], foeHp: st.hp[1] });
    }
    const hp = st.hp[0], foeHp = st.hp[1];
    return {
      baseAtk: baseA, baseDef: baseD, foeBaseAtk: foeA, foeBaseDef: foeD, advCount, colorKinds: kinds.size, slots,
      dealt, dealtPct: foeD > 0 ? dealt / foeD * 100 : 0, taken, healed, hp, hpPct: baseD > 0 ? hp / baseD * 100 : 0, minHp, lowPct: baseD > 0 ? minHp / baseD * 100 : 0, foeHp,
      lost: foeD - foeHp, lostPct: foeD > 0 ? (foeD - foeHp) / foeD * 100 : 0, // 對手實際少掉的血（超過 100% 也照算）
      ignored: bad.n, // 模擬不了、沒算進去的技能效果數（> 0＝結果不可信）
      phases,
    };
  }

  /* ---------------------------------------------------------------- 挑卡與排列 */
  /* 排法的名次：[第幾級, 依序要比的數字...]，大的好。opts.priority：
   *   'hp' ＝打贏（扣血滿 100%）之後優先保血：能打贏的比剩血 %（照畫面顯示的小數一位，差不到 0.1% 當一樣），剩血一樣比扣血
   *   'safe'＝打贏之後求最保險：先比「戰鬥中血量最低點」%，一樣再比最後剩血 %，再比扣血
   *   'dmg'（預設）＝扣血越多越好，扣血一樣比剩血
   * 打不贏的排法三種都比扣血。沒活下來、剩血低於 minHp、或中途血量低於 minLow 的排最後，比剩血（有設 minLow 就比最低點） */
  function rankOf(r, opts) {
    const minLow = num(opts.minLow);
    if (!(r.hp > 0 && r.hpPct >= num(opts.minHp) - 1e-9 && (!(minLow > 0) || r.lowPct >= minLow - 1e-9))) return [0, minLow > 0 ? r.minHp : r.hp, r.lost, 0];
    if (opts.priority !== 'hp' && opts.priority !== 'safe') return [1, r.lost, r.hp, 0];
    if (!(r.lostPct >= 100 - 1e-9)) return [1, r.lost, r.hp, 0];
    // 百分比照畫面顯示的小數一位比；'safe' 把兩個併成一個整數（原生版用同一個算法）
    if (opts.priority === 'safe') return [2, Math.round(r.lowPct * 10) * 100000 + Math.round(r.hpPct * 10), r.lost, r.hp];
    return [2, Math.round(r.hpPct * 10), r.lost, r.hp];
  }
  function cmpRank(a, b) { for (let i = 0; i < a.length; i++) { const d = a[i] - b[i]; if (d > 1e-6) return 1; if (d < -1e-6) return -1; } return 0; }
  const betterThan = (a, b, opts) => !b || cmpRank(rankOf(a, opts), rankOf(b, opts)) > 0;
  // 取捨線：沒有另一組「扣血和剩血都更好」的編組（求最保險時，剩血換成中途最低點）
  function pushFront(front, e, opts) {
    const k = opts && opts.priority === 'safe' ? 'lowPct' : 'hpPct';
    for (let i = 0; i < front.length; i++) { const f = front[i]; if (f.lost >= e.lost - 1e-6 && f[k] >= e[k] - 1e-9) return; }
    for (let i = front.length - 1; i >= 0; i--) { const f = front[i]; if (e.lost >= f.lost - 1e-6 && e[k] >= f[k] - 1e-9) front.splice(i, 1); }
    front.push(e);
  }
  const entryOf = (r, picks) => ({ lost: r.lost, lostPct: r.lostPct, hp: r.hp, hpPct: r.hpPct, lowPct: r.lowPct, picks });

  /* ---------------------------------------------------------------- 自動配特性與範圍
   * 卡片可以帶：auto: true（空的特性格由這裡決定裝什麼）、slots（特性格數）、traits（指定一定要帶的）、
   *             flex: { rl, rr }（範圍也由這裡決定，0～上限；沒有 flex 就用卡片自己的 rl／rr）
   * opts.auto ＝ { traits: [可以裝的特性名稱], dup（同一張能不能裝兩個同名的）, timeMs, starts }
   * 「挑哪些卡、放第幾格、裝什麼特性、範圍多少」一起做爬山搜尋（多起點）。不保證最佳。 */
  const MAX_SLOTS = 3;
  const traitBase = (n) => String(n).replace(/ (II|III)$/, '');
  const needsAuto = (c) => !!(c.auto && (Math.min(MAX_SLOTS, c.slots | 0) > (c.traits || []).length || c.flex));

  // 自動配特性用的共用工具：一格怎麼組（make）、配置瘦身（trim）。optimizeAuto 和原生搜尋結果的合併（mergeAuto）共用，規則只有一份
  function autoTools(options, opp, opts) {
    const A = opts.auto;
    const names = (A.traits || []).filter((n) => opts.catalog && opts.catalog[n]);
    const simOpts = Object.assign({}, opts, { detail: false });
    const freeOf = (c) => (c.auto ? Math.max(0, Math.min(MAX_SLOTS, c.slots | 0) - (c.traits || []).length) : 0);
    const flexOf = (c) => (c.auto && c.flex ? c.flex : null);
    const counter = { tried: 0 };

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
    // 配置瘦身：拿掉不影響結果的特性、把用不到的範圍收回來 →「最少需要這樣」
    function trim(entry) {
      if (!entry || !entry.picks) return entry;
      const picks = entry.picks.slice();
      const base = simulate(picks, opp, simOpts);
      const same = () => { const r = simulate(picks, opp, simOpts); counter.tried++; return r.lost >= base.lost - 1e-6 && r.hp >= base.hp - 1e-6 && r.minHp >= base.minHp - 1e-6; };
      for (let a = 0; a < N; a++) {
        if (!picks[a] || !picks[a].card.auto) continue;
        const orig = options.find((o) => o.card.id === picks[a].card.id && o.color === picks[a].color);
        const locked = ((orig && orig.card.traits) || []).length;
        const apply = (patch) => { const old = picks[a]; picks[a] = { color: old.color, card: Object.assign({}, old.card, patch) }; if (same()) return true; picks[a] = old; return false; };
        for (let j = picks[a].card.traits.length - 1; j >= locked; j--) { const t = picks[a].card.traits.slice(); t.splice(j, 1); apply({ traits: t }); }
        if (picks[a].card.flex) for (const k of ['rl', 'rr']) while (picks[a].card[k] > 0 && apply({ [k]: picks[a].card[k] - 1 })) { /* 一直收到會變差為止 */ }
      }
      return entryOf(simulate(picks, opp, simOpts), picks);
    }
    return { A, names, simOpts, freeOf, flexOf, make, trim, counter };
  }

  function optimizeAuto(options, opp, opts, filled, nCards) {
    const { A, names, simOpts, flexOf, make, trim: trimOne, counter } = autoTools(options, opp, opts);
    const now = typeof performance !== 'undefined' ? () => performance.now() : () => Date.now();
    const deadline = now() + (A.timeMs || 4000), maxStarts = A.starts || 40;
    let best = null, tried = 0; const front = [];
    const toPicks = (st) => st.map((e) => (e ? e.pick : null));
    function evaluate(st) {
      const picks = toPicks(st);
      const r = simulate(picks, opp, simOpts); tried++;
      const e = entryOf(r, null);
      let keep = false;
      if (betterThan(r, best, opts)) { best = e; keep = true; }
      const n = front.length; pushFront(front, e, opts);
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

    let seed = 12345 + 7919 * (A.seed | 0); const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; }; // 分好幾輪搜尋時每輪換起點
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

    const trimmed = new Map();
    const t = (e) => { if (e && !trimmed.has(e)) trimmed.set(e, trimOne(e)); return e ? trimmed.get(e) : e; };
    const out = finish(t(best), front.filter((e) => e.picks).map(t), opp, opts, { exact: false, auto: true, tried: tried + counter.tried, starts, cards: nCards });
    return out;
  }

  /* pool: [{ id, name, recipe, colors: [..], atk, def, rl, rr, traits, on }]
     opts 除了 simulate 的，再加 { priority（'dmg'｜'hp'，見 rankOf）, minHp（剩血至少 %）, unique（同一配方只放一張）, limit（窮舉上限） }
     回傳 { best, front（取捨線，扣血多到少）, exact（有沒有把所有排法算完）, tried, cards } */
  // 卡池 → 選項（每張卡 × 能做的顏色）、組數（同一配方算一組）、要放幾張
  function setupPool(pool, opts) {
    const cards = (pool || []).filter((c) => c && c.on !== false && (num(c.atk) > 0 || num(c.def) > 0));
    const key = cards.map((c, i) => (opts.unique === false ? 'c' + i : 'r:' + ((c.recipe || c.name || '').trim() || 'c' + i)));
    // 每個「這張卡用這個顏色」是一個選項
    const options = [];
    cards.forEach((c, i) => { const cs = (c.colors || []).filter(isColor); (cs.length ? [...new Set(cs)] : [-1]).forEach((color) => options.push({ card: c, color, ci: i, key: key[i] })); });
    const groups = new Set(key).size;
    return { cards, key, options, groups, filled: Math.min(N, groups) };
  }
  function optimize(pool, opp, opts) {
    opts = opts || {};
    const { cards, key, options, groups, filled } = setupPool(pool, opts);
    const minHpPct = num(opts.minHp);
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
      const e = entryOf(r, null);
      let keep = false;
      if (betterThan(r, best, opts)) { best = e; keep = true; }
      const n = front.length; pushFront(front, e, opts);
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
    return Object.assign({}, extra, { best: b, feasible: !!b && b.hp > 0 && b.hpPct >= minHpPct - 1e-9 && (!(num(opts.minLow) > 0) || b.lowPct >= num(opts.minLow) - 1e-9), front, detail, raw: { best, front, extra } });
  }

  /* ---------------------------------------------------------------- 原生搜尋（桌面版 InFalsusDeck.exe；src/native/deck_search.cu）
   * 搜尋的事和 optimizeAuto 一樣（挑卡、位置、空特性格裝什麼、flex 範圍），規則照 autoTools 的 make：
   * 空格數＝min(3, 特性格) − 指定的；dup＝false 時同一張不裝同名（含指定的）；flex 的左右範圍 0～上限、其他照卡片；同一配方只放一張。
   * 名次照 rankOf。原生只負責「找」；找到的每一組都在這裡用 JS 的 simulate 重算、和 JS 自己的結果合併後才採用（mergeAuto）。 */
  // 原生版的上限（deck_native/deck_search.cu 的 MAXTR、MAXOPT、MAXHAVE、OPP_T、LOCK_T、MAXEFF）
  const NATIVE_MAX = { traits: 1024, options: 4096, have: 128, oppTraits: 12, locked: 3, effects: 4 };
  // 顏色條件的編碼：整數照寫；其他（沒填、null…）用不會撞到真顏色的負數，和 simulate 的「!==」比較結果一樣
  const colorCode = (v) => (Number.isInteger(v) ? v : v === undefined ? -98 : v === null ? -97 : -96);
  /* 回傳 { ok, text（給原生的純數字文字）, ctx（解碼用） }。沒有要自動配的卡時 ok＝false（不用原生）。
   * 有模擬不了的技能、或超過原生的上限：ok＝false 並在 reason 說明（只用 JS，介面照常標「不可信」），不會默默把技能拿掉。
   * 格式 DECK 2：技能一行「時機 同名編號 效果數 (種類 對象 數值 次數 顏色)×效果數」，種類照 KINDS、對象 0＝自己方 1＝對手方。 */
  function nativeInput(pool, opp, opts, cfg) {
    cfg = cfg || {};
    const { options, filled } = setupPool(pool, opts);
    if (!opts.auto || !options.some((o) => needsAuto(o.card))) return { ok: false };
    const { names, freeOf, flexOf } = autoTools(options, opp, opts);
    const fail = (reason) => ({ ok: false, reason });
    // 會被模擬到的技能都要模擬得了：對手的、卡池指定的、自動配的候選
    const probs = [];
    for (let i = 0; i < N; i++) probs.push(...skillProblems(((opp && opp[i]) || {}).traits || [], opts.catalog, 'foe'));
    for (const o of options) probs.push(...skillProblems(o.card.traits || [], opts.catalog, 'me'));
    probs.push(...skillProblems(names, opts.catalog, 'me'));
    if (probs.length) {
      const p = probs[0], nm = typeof p.skill === 'string' ? p.skill : '自訂技能';
      return fail('有 ' + probs.length + ' 個技能模擬不了（例如「' + nm + '」：' + p.problem + '）');
    }
    const table = [], index = new Map(), bases = new Map();
    const baseId = (b) => { if (!bases.has(b)) bases.set(b, bases.size); return bases.get(b); };
    let tooMany = '';
    // 技能表：名稱（查 catalog）或自訂物件。base：同名判定用（自訂的各自獨立）
    const tid = (t) => {
      const k = typeof t === 'string' ? 'n:' + t : 'o:' + JSON.stringify(t);
      if (index.has(k)) return index.get(k);
      const s = normSkill(t, opts.catalog);
      if (!s || TRIGGERS.indexOf(s.trigger) < 0) { tooMany = tooMany || '技能格式不對'; index.set(k, -1); return -1; }
      if (s.effects.length > NATIVE_MAX.effects) tooMany = tooMany || '有技能的效果超過 ' + NATIVE_MAX.effects + ' 個';
      const id = table.length;
      const row = [TRIGGERS.indexOf(s.trigger), typeof t === 'string' ? baseId(traitBase(t)) : baseId('#' + id), s.effects.length];
      for (const e of s.effects) row.push(KINDS.indexOf(e.kind), e.target === 'self' ? 0 : 1, e.value, e.times, colorCode(e.color));
      table.push(row);
      index.set(k, id); return id;
    };
    const have = names.map(tid);
    const keys = [...new Set(options.map((o) => o.key))];
    const lines = ['DECK 3'];
    const pct = opts.colorPct === undefined || opts.colorPct === '' ? 5 : num(opts.colorPct);
    // 顏色：歸零的條件要比原本的值（simulate 用 !==），所以照 colorCode 寫；對手那一格整個沒有＝-99（simulate 當作「沒有卡」一定歸零）
    const oppRows = [0, 1, 2, 3, 4].map((i) => {
      const o0 = opp && opp[i], o = o0 || {};
      const ts = (o.traits || []).map(tid);
      if (ts.length > NATIVE_MAX.oppTraits) tooMany = tooMany || '對手一張卡的技能超過 ' + NATIVE_MAX.oppTraits + ' 個';
      return [o0 ? colorCode(o.color) : -99, num(o.atk), num(o.def), o.rl | 0, o.rr | 0, ts.length].concat(ts).join(' ');
    });
    const optRows = options.map((o) => {
      const c = o.card, f = flexOf(c);
      const locked = (c.traits || []).map(tid);
      if (locked.length > NATIVE_MAX.locked) tooMany = tooMany || '有卡指定的特性超過 ' + NATIVE_MAX.locked + ' 個';
      return [keys.indexOf(o.key), colorCode(o.color), num(c.atk), num(c.def), freeOf(c), c.rl | 0, c.rr | 0, f ? f.rl | 0 : -1, f ? f.rr | 0 : -1, locked.length].concat(locked).join(' ');
    });
    if (table.length > NATIVE_MAX.traits) tooMany = tooMany || '技能種類超過 ' + NATIVE_MAX.traits + ' 個';
    if (options.length > NATIVE_MAX.options) tooMany = tooMany || '候選卡超過 ' + NATIVE_MAX.options + ' 張';
    if (have.length > NATIVE_MAX.have) tooMany = tooMany || '可以裝的特性超過 ' + NATIVE_MAX.have + ' 種';
    if (tooMany) return fail(tooMany);
    lines.push([num(opts.level), pct, num(opts.near), num(opts.brk), opts.stack === 'mul' ? 1 : 0, num(opts.minHp), opts.priority === 'hp' ? 1 : opts.priority === 'safe' ? 2 : 0, opts.auto.dup ? 1 : 0, filled, num(opts.foeExtra), num(opts.minLow)].join(' '));
    lines.push(String(table.length)); for (const t of table) lines.push(t.join(' '));
    lines.push([have.length].concat(have).join(' '));
    for (const r of oppRows) lines.push(r);
    lines.push(String(options.length)); for (const r of optRows) lines.push(r);
    // haveNames[j] 對應原生輸出的特性編號 j（和 have 同順序）
    return { ok: true, text: lines.join('\n') + '\n', ctx: { options, haveNames: names.slice(), filled, traits: table.length } };
  }
  // 原生回傳的一行（D …｜五格「選項,特性,特性,特性,左,右」）→ autoTools 的格子狀態；格式不對回傳 null
  function nativeDecode(pool, opp, opts, ctx, line) {
    const m = /^D [^|]*\|(.*)$/.exec(String(line).trim()); if (!m) return null; // trim：Windows 的輸出行尾有 \r（. 不吃 \r）
    const { make, freeOf } = autoTools(ctx.options, opp, opts);
    const slots = m[1].trim().split(';').map((x) => x.trim());
    if (slots.length !== N) return null;
    const st = []; const used = new Set();
    for (const sl of slots) {
      const v = sl.split(',').map(Number);
      if (v[0] < 0) { st.push(null); continue; }
      const o = ctx.options[v[0]]; if (!o || used.has(o.key)) return null;
      used.add(o.key);
      const n = freeOf(o.card), tr = [];
      for (let j = 0; j < n; j++) { const t = v[1 + j]; tr.push(t >= 0 && ctx.haveNames[t] ? ctx.haveNames[t] : ''); }
      st.push(make(o, tr, v[4], v[5]));
    }
    return st;
  }
  /* JS 的結果（optimize 回傳的 raw）＋原生找到的編組（nativeDecode 的狀態）→ 用 JS simulate 重算、照 rankOf 挑最好的、取捨線合併、瘦身 → finish。
   * 所以主要目標不會比 JS 自己找的差。extra 會帶到結果（engine、原生的統計） */
  function mergeAuto(pool, opp, opts, jsRaw, states, extra) {
    const { options, cards } = setupPool(pool, opts);
    const { simOpts, trim, counter } = autoTools(options, opp, opts);
    let best = null; const front = []; let fromNative = 0, nativeBetter = false;
    const consider = (picks, native) => {
      const r = simulate(picks, opp, simOpts);
      const e = entryOf(r, picks.slice());
      if (betterThan(r, best, opts)) { best = e; nativeBetter = native; }
      pushFront(front, e, opts);
      if (native) fromNative++;
    };
    if (jsRaw && jsRaw.best && jsRaw.best.picks) consider(jsRaw.best.picks, false);
    for (const e of (jsRaw && jsRaw.front) || []) if (e && e.picks) consider(e.picks, false);
    for (const st of states || []) if (st) consider(st.map((e) => (e ? e.pick : null)), true);
    const trimmed = new Map();
    const t = (e) => { if (e && !trimmed.has(e)) trimmed.set(e, trim(e)); return e ? trimmed.get(e) : e; };
    const base = (jsRaw && jsRaw.extra) || { exact: false, auto: true, tried: 0, starts: 0, cards: cards.length };
    return finish(t(best), front.filter((e) => e.picks).map(t), opp, opts, Object.assign({}, base, { tried: (base.tried || 0) + counter.tried, nativeDecks: fromNative, nativeBest: nativeBetter }, extra || {}));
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
    setupPool, nativeInput, nativeDecode, mergeAuto, normSkill, effectProblem, skillProblems, TRIGGERS, KINDS, BEATS, ADV, EMPTY, SLOTS: N, advantage, difficulty, window5, resolveTraits, simulate, optimize, finish, rankOf, traitBase,
    newId, normOpp, oppEmpty, oppSig, normOppTeams, normMyTeams, normSlots, snapshotCard, teamPicks, findCraft, uniqueName, mergeTeams, mergeDeck,
  };
});
