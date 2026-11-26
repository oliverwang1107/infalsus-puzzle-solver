'use strict';
/*
 * 第 2 階段（製卡 CPU 加速）的改前改後量測：在桌面測試版（WebView2＋原生引擎，和使用者平常一樣的路徑）裡，
 * 同一組配方、同樣的每題時限，從頭製卡，比較幾種設定（同時解幾種 × 有沒有用已知的解當下界）。
 *
 *   先用 INFALSUS_DATA_DIR=<暫存資料夾> 和 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<埠> 開「量測用」的測試版，然後：
 *   node test/desktop_bench.js <埠> <存檔 JSON（複製檔）> <配方名稱,…> <每題秒數> <設定,…> <輸出 JSON> [fine]
 *     設定＝「同時解幾種:下界 on/off」，例如 1:off,1:on,4:on。fine＝也掃攻防取捨線（預設只做平衡／偏攻／偏防）
 * 輸出每種設定的總時間、解了幾題、證明幾題，以及「兩種設定都證明最佳的題目，分數是否一樣」。
 * 只在量測用的存檔資料夾裡動；不會寫回複製檔。
 */
const fs = require('fs');
const [portS, stateFile, namesS, secS, cfgS, outFile, fineS] = process.argv.slice(2);
const PORT = +portS, NAMES = namesS.split(','), SEC = +secS, FINE = fineS === 'fine';
const CFGS = cfgS.split(',').map((x) => { const [p, l] = x.split(':'); return { par: +p || 1, lb: l !== 'off', name: x }; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, seq = 0; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('頁面裡出錯：' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  return r.result.value;
}
const W = { balanced: [1, 1], atk: [1, 0.001], def: [0.001, 1], front: [0.001, 1] };
const goalOf = (key) => (key[0] === 'f' ? 'front' : key.split('|')[2]);
(async () => {
  const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  const page = list.find((t) => t.type === 'page' && /app\.localhost/.test(t.url));
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data);
    if (d.method === 'Page.javascriptDialogOpening') { send('Page.handleJavaScriptDialog', { accept: true }); return; }
    if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); if (d.error) p.reject(new Error(d.error.message)); else p.resolve(d.result); } };
  await send('Page.enable'); await send('Runtime.enable');
  const base = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const results = [];
  for (const cfg of CFGS) {
    const st = JSON.parse(JSON.stringify(base));
    st.deck.craft.skip = {}; for (const n of Object.keys(st.recipes)) if (!NAMES.includes(n)) st.deck.craft.skip[n] = true;
    for (const n of NAMES) delete st.deck.craft.done[n]; // 這幾張從頭做
    Object.assign(st.deck.craft, { time: SEC, fine: FINE, par: cfg.par, lb: cfg.lb, minLevel: 0 });
    await ev('(__app.load(' + JSON.stringify(st) + '), true)');
    await sleep(500);
    await ev(`(document.getElementById('btnDeck').click(), true)`);
    const t0 = Date.now();
    await ev(`(document.getElementById('btnCraftRun').click(), true)`);
    for (;;) { await sleep(1000); if (await ev(`!document.getElementById('btnCraftRun').disabled`)) break; if (Date.now() - t0 > 6 * 3600000) throw new Error('太久'); }
    const ms = Date.now() - t0;
    const done = await ev(`(() => { const o = {}; for (const n of ${JSON.stringify(NAMES)}) { const d = __app.state.deck.craft.done[n]; if (d) o[n] = { cands: d.cands.length, tasks: d.tasks, partial: !!d.partial }; } return o; })()`);
    const tasks = {}; let solved = 0, proved = 0, none = 0, timeout = 0;
    for (const [n, d] of Object.entries(done)) for (const [k, r] of Object.entries(d.tasks || {})) {
      tasks[n + '#' + k] = r; if (r.by) continue; solved++;
      if (r.st === 'proved') proved++; else if (r.st === 'none') none++; else timeout++;
    }
    const row = { cfg: cfg.name, ms, solved, proved, none, timeout, cands: Object.values(done).reduce((a, d) => a + d.cands, 0), progress: await ev(`document.getElementById('craftProgress').textContent`), tasks };
    results.push(row);
    console.log(cfg.name.padEnd(8) + ' ' + (ms / 1000).toFixed(1).padStart(7) + ' 秒・解 ' + solved + ' 題（證明 ' + proved + '、證明沒解 ' + none + '、沒證明 ' + timeout + '）・卡 ' + row.cands + ' 張');
  }
  // 一致性：兩種設定都證明的題目，分數必須一樣（同分不同擺法可以）；證明沒解的也要一致
  const a = results[0];
  for (const b of results.slice(1)) {
    let both = 0, diff = [];
    for (const [k, ra] of Object.entries(a.tasks)) {
      const rb = b.tasks[k]; if (!rb) continue;
      const pa = ra.st === 'proved' || ra.st === 'none', pb = rb.st === 'proved' || rb.st === 'none';
      if (!pa || !pb) continue;
      both++;
      const g = W[goalOf(k.split('#')[1])];
      const va = ra.got ? g[0] * ra.fa + g[1] * ra.fd : -1, vb = rb.got ? g[0] * rb.fa + g[1] * rb.fd : -1;
      if (Math.abs(va - vb) > 1e-6 * Math.max(1, Math.abs(va))) diff.push(k + '：' + va + ' vs ' + vb);
    }
    console.log('一致性 ' + a.cfg + ' vs ' + b.cfg + '：兩邊都證明的 ' + both + ' 題，分數不同 ' + diff.length + ' 題' + (diff.length ? '：' + diff.slice(0, 5).join('；') : ''));
    b.consistency = { against: a.cfg, both, diff };
  }
  fs.writeFileSync(outFile, JSON.stringify(results.map((r) => Object.assign({}, r, { tasks: undefined })), null, 1));
  ws.close();
})().catch((e) => { console.error('失敗：' + e.message); try { ws && ws.close(); } catch (e2) { /* 關掉 */ } process.exitCode = 1; });
