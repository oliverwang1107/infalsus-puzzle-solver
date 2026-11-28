/* 自動製卡的流程（和畫面、引擎無關的部分）：一張配方要解哪些題目、哪些可以跳過、結果怎麼記、怎麼接著上次繼續。
 *
 * 一張配方的結果（state.deck.craft.done[配方名稱]）：
 *   { sig, cands: [候選卡…], t,
 *     tasks: { 題目鍵: 紀錄 }（新版才有；舊版只有 cands）,
 *     partial: true（還沒做完；下次「開始製卡」會接著做）, lim（做完時的每題時限，毫秒）, fine: true（有掃攻防取捨線） }
 *   候選卡 cands **只能往後加，不能刪、不能重排**：編組卡片 id（a:配方:k）和「看怎麼擺」靠它的位置 k。
 *
 * 題目：
 *   - 目標題（和舊版一樣）：顏色 × 平衡／偏攻／偏防 × 門檻 q＝[特性格, 範圍左, 範圍右]。鍵 g|顏色|目標|s,l,r
 *   - 取捨線題（新）：顏色 × 懲罰上限 p × 門檻 q × 「基礎攻擊至少 a」，目標偏防。鍵 f|顏色|p|a|s,l,r
 *     每個 (顏色, p, q) 從 a＝0 開始，解出基礎攻擊 A' 後下一題跳到「比 A' 大的下一個可能值」，直到沒解。
 *     取捨線上任何一點 (A*×m, D*×m) 都會在 p＝它的懲罰、a＝A* 那一題被找到（或找到攻防都不比它差的），所以每題都證明最佳時不漏。
 * 紀錄：{ q, a?, st, lim, ms, n, t, got?, fa?, fd?, A?, k?, zero? }
 *   st：proved（證明最佳）、timeout（時間到，留目前最好）、none（證明沒有解）、none?（時間到也沒找到解）
 *   lim：這筆紀錄是用多長的時限得到的（舊版換算來的是 0 ＝不知道）。k：解出來的卡在 cands 的位置（攻或防是 0 的不收，k＝-1、zero＝1）
 * 跳過規則（同舊版，加上「時限」）：某題的解順便達到更嚴的門檻，那些門檻在同一條鏈上就不用再解；沒解的門檻，更嚴的也跳過。
 *   這一輪的時限是 T 時，只有「已證明」或「用至少 T 的時限得到」的紀錄算數；其餘（例如舊版的時間到）會重解。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CraftFlow = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const GOALS = ['balanced', 'atk', 'def'];
  // 目標的權重（和 Solver.goalWeights 一樣；front＝取捨線題，偏防）
  const WEIGHT = { balanced: [1, 1], atk: [1, 0.001], def: [0.001, 1], front: [0.001, 1] };
  const valOf = (goal, fa, fd) => WEIGHT[goal][0] * fa + WEIGHT[goal][1] * fd;
  const le3 = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] <= b[2];
  const qs = (q) => q[0] + ',' + q[1] + ',' + q[2];
  const keyGoal = (color, goal, q) => 'g|' + color + '|' + goal + '|' + qs(q);
  const keyFront = (color, p, a, q) => 'f|' + color + '|' + p + '|' + a + '|' + qs(q);
  const hasResult = (r) => !!(r && r.got);
  const proved = (r) => r.st === 'proved' || r.st === 'none';
  const known = (r, T) => proved(r) || (r.lim || 0) >= T; // 這一輪（時限 T）可以直接採用的紀錄
  const isDead = (r) => r.st === 'none' || r.st === 'none?';

  // 舊版的結果（只有 cands）換成保守的題目紀錄：只有收進 cands 的題目知道結果；狀態照存的，時限當作不知道（0）
  function migrate(done) {
    if (!done || done.tasks) return done;
    done.tasks = {};
    (done.cands || []).forEach((c, k) => {
      if (!c || !c.v || GOALS.indexOf(c.goal) < 0) return;
      const q = [c.v.slots | 0, c.v.rl | 0, c.v.rr | 0];
      const key = keyGoal(c.color, c.goal, q);
      const rec = { q, st: c.status === 'proved' ? 'proved' : 'timeout', lim: 0, ms: 0, n: 1, t: done.t || 0, got: [c.slots | 0, c.rl | 0, c.rr | 0], fa: c.atk, fd: c.def, k, old: 1 };
      const prev = done.tasks[key];
      if (!prev || valOf(c.goal, rec.fa, rec.fd) > valOf(c.goal, prev.fa, prev.fd)) done.tasks[key] = rec;
    });
    return done;
  }
  const newDone = (sig) => ({ sig, cands: [], tasks: {}, t: Date.now(), partial: true });

  // 這張配方做完了嗎（「開始製卡」會跳過做完的；「接著找最佳」不管這個）
  const isComplete = (done, fine) => !!done && !done.partial && (!fine || !!done.fine);

  // 畫面用的統計。舊版資料（沒有 tasks）從 cands 推：有幾張是證明最佳的
  function stats(done) {
    const out = { tasks: 0, proved: 0, timeout: 0, none: 0, old: !done || !done.tasks, partial: !!(done && done.partial), fine: !!(done && done.fine) };
    if (!done) return out;
    if (!done.tasks) { for (const c of done.cands || []) { out.tasks++; if (c.status === 'proved') out.proved++; else out.timeout++; } return out; }
    for (const k in done.tasks) {
      const r = done.tasks[k]; out.tasks++;
      if (r.st === 'proved') out.proved++; else if (r.st === 'none') out.none++; else out.timeout++;
    }
    return out;
  }

  // 接著找最佳會用到的每題時限（毫秒）：base → ×4 → ×16…，一題最多給一小時（第一輪一定做）
  function roundLimits(base) { const out = [base]; while (out[out.length - 1] * 4 <= 3600000) out.push(out[out.length - 1] * 4); return out; }
  /* 時限 T 的這一輪要重解幾題舊的、最壞要多久。dones：這次要做的各張配方的結果（照做的順序）；par：同時做幾條鏈。
   * 要重解的＝沒證明、而且以前給的時間比 T 短（用至少 T 解過的直接沿用，見 known）。
   * 時間照 runRecipe 的排法算：配方一張接一張；同一張裡鏈內一題接一題，最多 par 條鏈同時做（先目標題、再取捨線題），
   * 所以只剩少數幾條鏈時跑不滿 par。跳過規則只會讓它更快；做的途中才冒出來的新題目沒算在內。 */
  function estimate(dones, T, par) {
    let n = 0, ms = 0;
    for (const d of dones) {
      if (!d) continue;
      const tasks = (d.tasks ? d : migrate(Object.assign({}, d))).tasks; // 舊版結果：在複本上換算，不動原本的
      const goals = new Map(), fronts = new Map();
      for (const key in tasks) {
        if (known(tasks[key], T)) continue;
        const m = key[0] === 'f' ? fronts : goals, p = key.split('|'), chain = p[1] + '|' + p[2]; // 顏色|目標，或顏色|懲罰上限
        m.set(chain, (m.get(chain) || 0) + 1); n++;
      }
      const busy = new Array(Math.max(1, par | 0)).fill(0);
      for (const len of [...goals.values(), ...fronts.values()]) { let i = 0; for (let j = 1; j < busy.length; j++) if (busy[j] < busy[i]) i = j; busy[i] += len * T; }
      ms += Math.max(...busy);
    }
    return { n, ms };
  }

  // 解出來的卡收進 cands（攻防都要 > 0；和已有的一樣就不重複收，回傳原本那張的位置）
  function addCand(done, color, goal, v, status, res) {
    const atk = Math.round(res.fa), def = Math.round(res.fd);
    if (atk <= 0 || def <= 0) return -1;
    const got = res.got;
    const i = done.cands.findIndex((c) => c && c.color === color && c.atk === atk && c.def === def && c.slots === got[0] && c.rl === got[1] && c.rr === got[2]);
    if (i >= 0) { if (status === 'proved' && done.cands[i].status !== 'proved') done.cands[i].status = 'proved'; return i; }
    done.cands.push({ color, goal, v, atk, def, slots: got[0], rl: got[1], rr: got[2], status, pieces: res.pieces || [] });
    return done.cands.length - 1;
  }

  // 同一題的新舊紀錄合併：不丟掉已證明的、不拿比較差的解蓋掉比較好的；時限取大的
  function mergeRec(old, rec, goal) {
    if (!old) return rec;
    const n = (old.n || 0) + 1, lim = Math.max(old.lim || 0, rec.lim || 0);
    if (proved(old) && !proved(rec)) return Object.assign({}, old, { n, lim });
    if (hasResult(old) && (!hasResult(rec) || valOf(goal, old.fa, old.fd) > valOf(goal, rec.fa, rec.fd) + 1e-6)) {
      // 舊的解比較好（或這次沒找到）：留舊的解；這次證明了的話（不可能比舊解差）照樣標證明
      return Object.assign({}, old, { n, lim, st: rec.st === 'proved' ? 'proved' : old.st, ms: rec.ms, t: rec.t });
    }
    return Object.assign({}, rec, { n, lim });
  }

  /* 做一張配方。ctx：
   *   plan: { colors, points, main }（app 的 craftPlan）、done（會直接修改；新做的給 newDone(sig)）
   *   T: 這一輪每題時限（毫秒）、fine: 要不要掃取捨線、cap: 懲罰上限（取捨線的 p＝0…cap−1）、sums: 可能的基礎攻擊（由小到大）
   *   solve(v, T, lb) → Promise<{ status: 'proved'|'timeout'|'stopped'|'error', ms, res: null | { fa, fd, A, P（有效懲罰）, got, pieces } }>
   *     lb：已知的解的分數（這題的目標權重），引擎只找比它好的（拿來剪枝；沒有就是 undefined）
   *   par：同時做幾條鏈（預設 1）；lowerBound: false＝不帶下界（對照用）
   *   isCancelled()、onTask({ key, v, rec, solves, skipped })：每解完一題（app 在這裡存檔、更新進度）
   * 回傳 { solves, skipped, cancelled }。中途停掉時，做完的題目都已經寫進 done。 */
  async function runRecipe(ctx) {
    const { plan, done, T, fine } = ctx;
    migrate(done);
    let solves = 0, skipped = 0, cancelled = false;
    const chains = {}; // 鏈 → [紀錄]（含這一輪新加的）
    const chainOf = (key) => key.slice(0, key.lastIndexOf('|'));
    const sweepChainOf = (key) => { const p = key.split('|'); return p[0] + '|' + p[1] + '|' + p[2]; };
    for (const key in done.tasks) { const c = key[0] === 'f' ? sweepChainOf(key) : chainOf(key); (chains[c] = chains[c] || []).push(done.tasks[key]); }
    const listOf = (c) => (chains[c] = chains[c] || []);
    const stop = () => cancelled || (ctx.isCancelled && ctx.isCancelled() && (cancelled = true));

    async function solveTask(key, chain, v, goal, extra, inc) {
      const out = await ctx.solve(v, T, inc ? inc.lb : undefined) || { status: 'error', res: null };
      if (out.status === 'stopped') { cancelled = true; if (out.res) addCand(done, v.color, goal, v, 'timeout', out.res); return null; } // 停掉的這題不記（下次重解），找到的卡照收
      solves++;
      const rec = Object.assign({ st: '', lim: T, ms: out.ms || 0, n: 1, t: Date.now() }, extra);
      if (!out.res) {
        rec.st = out.status === 'proved' ? 'none' : 'none?';
        // 有給下界卻「證明沒有比它好的解」：照理不會發生（下界來自一個符合這題條件的解）。保守記成不確定、下次不帶下界重解
        if (inc && rec.st === 'none') { rec.st = 'none?'; rec.lim = 0; }
      } else {
        rec.st = out.status === 'proved' ? 'proved' : 'timeout';
        rec.got = out.res.got.slice(); rec.fa = out.res.fa; rec.fd = out.res.fd; rec.A = out.res.A;
        if (out.res.P !== undefined) rec.P = out.res.P;
        rec.k = addCand(done, v.color, goal, v, rec.st, out.res);
        if (rec.k < 0) rec.zero = 1;
      }
      const merged = mergeRec(done.tasks[key], rec, goal);
      const list = listOf(chain), i = list.indexOf(done.tasks[key]);
      if (i >= 0) list[i] = merged; else list.push(merged);
      done.tasks[key] = merged;
      done.t = Date.now();
      if (ctx.onTask) await ctx.onTask({ key, v, rec: merged, solves, skipped });
      return merged;
    }

    // 被跳過的題目如果自己有沒證明的舊紀錄，而涵蓋它的是已證明的：它的最佳就是那個解（放寬的題目的最佳解也符合它的條件），改記成已證明
    function settle(key, chain, by, extra) {
      const own = done.tasks[key];
      if (!own || proved(own) || !proved(by)) return;
      const rec = Object.assign({}, own, extra, { st: by.st, lim: Math.max(own.lim || 0, by.lim || 0), by: 1 });
      if (hasResult(by)) { Object.assign(rec, { got: by.got.slice(), fa: by.fa, fd: by.fd, A: by.A, k: by.k, zero: by.zero }); if (by.P !== undefined) rec.P = by.P; else delete rec.P; }
      else { delete rec.got; delete rec.fa; delete rec.fd; delete rec.A; delete rec.k; delete rec.P; }
      const list = listOf(chain), i = list.indexOf(own);
      if (i >= 0) list[i] = rec; else list.push(rec);
      done.tasks[key] = rec;
    }

    // 已知的解當下界（「至少要比這個好」）：同色、條件不比這題嚴的題目的解一定也符合這題的條件，所以這題的最佳不會比它差。
    // 目標題：門檻達到這題的就行；取捨線題還要基礎攻擊 ≥ a、懲罰 ≤ p（懲罰有記的才用）。回傳 { lb, by }，沒有就 null
    function incumbent(color, goal, q, a, p) {
      let best = null, bv = -Infinity;
      for (const key in done.tasks) {
        const r = done.tasks[key];
        if (!hasResult(r) || r.zero || !(r.fa > 0) || !(r.fd > 0) || +key.split('|')[1] !== color || !le3(q, r.got)) continue;
        if (goal === 'front' && !(r.A >= a - 1e-9 && r.P !== undefined && r.P <= p)) continue;
        const v = valOf(goal, r.fa, r.fd);
        if (v > bv) { bv = v; best = r; }
      }
      // 設得比那個解略低：引擎一定找得到那個解或更好的（證明最佳的意義不變）。
      // 舊版換算來的紀錄只有四捨五入過的攻防（誤差各 ≤ 0.5），所以再減半個單位
      const w = WEIGHT[goal], lb = bv * (1 - 1e-9) - 0.5 * (w[0] + w[1]) - 1e-6;
      return best && lb > 0 ? { lb, by: best } : null;
    }

    // 一條鏈＝一個顏色 × 一個目標（或取捨線的一個懲罰上限），鏈內照順序做（跳過規則要用前面的結果），鏈與鏈互相獨立
    async function goalChain(color, goal) {
      const chain = 'g|' + color + '|' + goal;
      for (const q of plan.points) {
        if (stop()) return false;
        const list = listOf(chain), key = keyGoal(color, goal, q);
        const by = list.find((r) => known(r, T) && hasResult(r) && le3(r.q, q) && le3(q, r.got)) || list.find((r) => known(r, T) && isDead(r) && le3(r.q, q));
        if (by) { skipped++; settle(key, chain, by, {}); continue; }
        const v = { color, goal, want: color !== plan.main ? color : -1, slots: q[0], rl: q[1], rr: q[2] };
        if (!(await solveTask(key, chain, v, goal, { q }, ctx.lowerBound !== false ? incumbent(color, goal, q) : null))) return false;
      }
      return true;
    }
    const sums = ctx.sums && ctx.sums.length ? ctx.sums : [0];
    const nextSum = (A) => { for (const s of sums) if (s > A + 1e-9) return s; return undefined; };
    async function sweepChain(color, p) {
      const chain = 'f|' + color + '|' + p;
      for (const q of plan.points) {
        let a = 0;
        for (let guard = 0; guard < 1000 && a !== undefined; guard++) {
          if (stop()) return false;
          const list = listOf(chain);
          const cov = list.find((r) => known(r, T) && hasResult(r) && le3(r.q, q) && le3(q, r.got) && r.a <= a && a <= r.A + 1e-9);
          if (cov) { skipped++; settle(keyFront(color, p, a, q), chain, cov, { q, a }); a = nextSum(cov.A); continue; }
          const dead = list.find((r) => known(r, T) && isDead(r) && le3(r.q, q) && r.a <= a);
          if (dead) { skipped++; settle(keyFront(color, p, a, q), chain, dead, { q, a }); break; }
          const v = { color, goal: 'def', want: color !== plan.main ? color : -1, slots: q[0], rl: q[1], rr: q[2], minA: a, p };
          const rec = await solveTask(keyFront(color, p, a, q), chain, v, 'front', { q, a }, ctx.lowerBound !== false ? incumbent(color, 'front', q, a, p) : null);
          if (!rec) return false;
          if (!hasResult(rec)) break;
          a = nextSum(rec.A);
        }
      }
      // 上一輪（沒證明時）照當時的解跳出來的門檻，這一輪的路徑可能沒經過；被已證明的區間涵蓋的就一併標已證明
      for (const r of listOf(chain).slice()) {
        if (proved(r)) continue;
        const by = listOf(chain).find((x) => proved(x) && hasResult(x) && le3(x.q, r.q) && le3(r.q, x.got) && x.a <= r.a && r.a <= x.A + 1e-9) ||
          listOf(chain).find((x) => x.st === 'none' && le3(x.q, r.q) && x.a <= r.a);
        if (by) settle(keyFront(color, p, r.a, r.q), chain, by, {});
      }
      return true;
    }

    // 1) 目標題（平衡／偏攻／偏防），所有顏色先做；2) 取捨線題。par > 1 時同時做好幾條鏈（桌面版的原生引擎用；每題分到的執行緒變少）
    const jobs = [];
    for (const color of plan.colors) for (const goal of GOALS) jobs.push(() => goalChain(color, goal));
    if (fine) for (const color of plan.colors) for (let p = (ctx.cap || 3) - 1; p >= 0; p--) jobs.push(() => sweepChain(color, p));
    const par = Math.max(1, ctx.par | 0);
    if (par <= 1) {
      for (const job of jobs) if (!(await job())) return { solves, skipped, cancelled: true };
    } else {
      let next = 0, ok = true;
      await Promise.all(Array.from({ length: Math.min(par, jobs.length) }, async () => {
        while (ok && next < jobs.length) { const job = jobs[next++]; if (!(await job())) { ok = false; cancelled = true; } }
      }));
      if (!ok || cancelled) return { solves, skipped, cancelled: true };
    }
    return { solves, skipped, cancelled: false };
  }

  // 可能的基礎攻擊：區域攻擊的子集合和（由小到大，含 0）。區域很多時只取前 maxN 個以內（夠用：掃描只往上跳）
  function atkSums(zones, maxN) {
    let s = new Set([0]);
    for (const z of zones || []) { const v = +z.atk || 0; if (v <= 0) continue; const add = []; for (const x of s) add.push(x + v); for (const x of add) s.add(x); if (s.size > (maxN || 200000)) break; }
    return [...s].sort((a, b) => a - b);
  }

  /* ---------------------------------------------------------------- 存檔用的精簡格式
   * localStorage 只有約 500 萬字，製卡結果的擺法（pieces，每顆粒子約 97 字）和逐題紀錄佔大部分。
   * 只有「寫進 localStorage」時壓成字串（done.z＝1 表示壓過），讀回來展開；記憶體裡和「全部資料」匯出都是原本的格式（舊版讀得懂）。
   * 擺法：每顆「顏色|格數|效能|堆疊|名稱+名稱|q,r;q,r…」，顆與顆用「/」隔開。
   * 逐題紀錄：[狀態碼, lim, ms, n, t, q, got, fa, fd, A, k, a, zero, by, old, P]（沒有的欄位是 null，尾端的 null 省略）。 */
  const ST = ['', 'proved', 'timeout', 'none', 'none?'];
  const REC = ['lim', 'ms', 'n', 't', 'q', 'got', 'fa', 'fd', 'A', 'k', 'a', 'zero', 'by', 'old', 'P']; // 只能往後加（存檔裡是照位置記的）
  const packPieces = (list) => (list || []).map((p) => [p.color, p.size, p.eff, p.stack, (p.names || []).join('+'), (p.qr || []).map((c) => c[0] + ',' + c[1]).join(';')].join('|')).join('/');
  function unpackPieces(s) {
    if (typeof s !== 'string') return s || [];
    if (!s) return [];
    return s.split('/').map((x) => { const f = x.split('|'); return { color: +f[0], size: +f[1], eff: +f[2], stack: +f[3], names: f[4] ? f[4].split('+') : [], qr: f[5] ? f[5].split(';').map((c) => c.split(',').map(Number)) : [] }; });
  }
  function packTasks(tasks) {
    const out = {};
    for (const k in tasks) {
      const r = tasks[k], a = [ST.indexOf(r.st)];
      for (const f of REC) a.push(r[f] === undefined ? null : r[f]);
      while (a.length > 1 && a[a.length - 1] === null) a.pop();
      out[k] = a;
    }
    return out;
  }
  function unpackTasks(t) {
    const out = {};
    for (const k in t) {
      const a = t[k];
      if (!Array.isArray(a)) { out[k] = a; continue; }
      const r = { st: ST[a[0]] || '' };
      REC.forEach((f, i) => { const v = a[i + 1]; if (v !== null && v !== undefined) r[f] = v; });
      out[k] = r;
    }
    return out;
  }
  function packDone(d) {
    if (!d || d.z) return d;
    const out = Object.assign({}, d, { z: 1, cands: (d.cands || []).map((c) => (c && Array.isArray(c.pieces) ? Object.assign({}, c, { pieces: packPieces(c.pieces) }) : c)) });
    if (d.tasks) out.tasks = packTasks(d.tasks);
    return out;
  }
  function unpackDone(d) {
    if (!d || !d.z) return d;
    const out = Object.assign({}, d, { cands: (d.cands || []).map((c) => (c && typeof c.pieces === 'string' ? Object.assign({}, c, { pieces: unpackPieces(c.pieces) }) : c)) });
    delete out.z;
    if (d.tasks) out.tasks = unpackTasks(d.tasks);
    return out;
  }
  // 兩個值一不一樣（不管物件欄位順序；undefined 的欄位當作沒有）
  function same(a, b) {
    if (a === b) return true;
    if (typeof a === 'number' && typeof b === 'number') return a === b || (Number.isNaN(a) && Number.isNaN(b));
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
    const ka = Object.keys(a).filter((k) => a[k] !== undefined), kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && same(a[k], b[k]));
  }
  // 壓過再展開跟原本一模一樣才用壓的；不一樣就照原本的存（寧可佔空間也不能丟資料）
  function packDoneSafe(d) { const p = packDone(d); return same(unpackDone(JSON.parse(JSON.stringify(p))), JSON.parse(JSON.stringify(d))) ? p : d; }

  return { GOALS, WEIGHT, valOf, le3, keyGoal, keyFront, migrate, newDone, isComplete, stats, roundLimits, estimate, addCand, mergeRec, runRecipe, atkSums, packDone, unpackDone, packDoneSafe, same };
});
