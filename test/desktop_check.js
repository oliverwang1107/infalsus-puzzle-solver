'use strict';
/*
 * 桌面測試版（INFALSUS_FLAVOR=test 編的 InFalsusSolver.exe）裡面的檢查：透過 WebView2 的除錯埠連進去。
 * 啟動測試版時設環境變數 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<埠>，然後：
 *   node test/desktop_check.js <埠> <輸出資料夾>
 * 檢查：是測試版（標題、__DESKTOP.test）、存檔是全新的（不是正式版那份）、WebView2 的 localStorage 上限、
 * 用內建小配方（每題 1 秒）走一次原生引擎的自動製卡、存檔真的寫進去。不會碰正式版。
 */
const fs = require('fs');
const path = require('path');
const [portS, outDir] = process.argv.slice(2);
const PORT = +(portS || 9453);
fs.mkdirSync(outDir || '.', { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, seq = 0; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('頁面裡出錯：' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  return r.result.value;
}
async function waitFor(expr, ms, what) { const t0 = Date.now(); for (;;) { if (await ev(expr)) return; if (Date.now() - t0 > ms) throw new Error('等太久：' + what); await sleep(250); } }
(async () => {
  let list; for (let i = 0; i < 60 && !list; i++) { try { list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json(); } catch (e) { await sleep(500); } }
  if (!list) throw new Error('連不到測試版的除錯埠 ' + PORT);
  const page = list.find((t) => t.type === 'page' && /app\.localhost/.test(t.url));
  if (!page) throw new Error('找不到測試版的頁面：' + JSON.stringify(list.map((t) => t.url)));
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  ws.onmessage = (m) => { const d = JSON.parse(m.data);
    if (d.method === 'Page.javascriptDialogOpening') { send('Page.handleJavaScriptDialog', { accept: true }); return; }
    if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); if (d.error) p.reject(new Error(d.error.message)); else p.resolve(d.result); } };
  await send('Page.enable'); await send('Runtime.enable');
  await waitFor('document.readyState === "complete" && !!window.__app', 20000, '頁面載入');
  const info = await ev(`({ title: document.title, desk: window.__DESKTOP, url: location.href, keys: Object.keys(localStorage), stored: (localStorage.getItem('infalsus_solver_v1') || '').length, cards: __app.state.cards.length, recipes: Object.keys(__app.state.recipes).length, done: Object.keys(__app.state.deck.craft.done).length })`);
  console.log('測試版頁面：' + JSON.stringify(info));
  if (!info.desk || !info.desk.test || !/測試版/.test(info.title)) throw new Error('不是測試版');
  if (info.cards || info.recipes || info.done) throw new Error('存檔不是全新的（可能讀到正式版的）：' + JSON.stringify(info));
  if (process.argv[4] === 'readonly') { console.log('通過（只看不寫）'); ws.close(); return; }
  // localStorage 上限
  const quota = await ev(`(() => { const used = (localStorage.getItem('infalsus_solver_v1') || '').length; let lo = 0, hi = 16e6; while (hi - lo > 2000) { const mid = Math.floor((lo + hi) / 2); try { localStorage.setItem('__q', 'x'.repeat(mid)); lo = mid; } catch (e) { hi = mid; } } localStorage.removeItem('__q'); return { used, total: used + lo }; })()`);
  console.log('WebView2 localStorage 上限約 ' + quota.total.toLocaleString() + ' 字');
  // 原生引擎的自動製卡：內建小配方、每題 1 秒
  await ev(`(() => {
    const st = JSON.parse(JSON.stringify(__app.state));
    const B = JSON.parse(document.getElementById('presets-json').textContent).recipes;
    const r = JSON.parse(JSON.stringify(B.find((x) => x.name === '機靈的朋友'))); delete r.name; r.level = 5; r.color = 0;
    r.zv.forEach((z, i) => Object.assign(z, [{ slot: 1 }, { rl: 1 }, { rr: 1, turn: true }, { slot: 1 }][i] || {}));
    st.recipes = { '機靈的朋友': r };
    st.deck.craft = Object.assign(st.deck.craft, { time: 1, minLevel: 4, skip: {}, done: {} });
    for (const x of B) if (x.name !== '機靈的朋友') st.deck.craft.skip[x.name] = true;
    st.settings.threads = 4; // 測試用 4 個執行緒就好（同時解好幾種時每種是核心數 ÷ 並行數）
    __app.load(st); return true; })()`);
  await ev(`(document.getElementById('btnDeck').click(), true)`);
  await ev(`(document.getElementById('btnCraftRun').click(), true)`);
  await waitFor(`!document.getElementById('btnCraftRun').disabled && /製卡完成/.test(document.getElementById('craftProgress').textContent)`, 300000, '製卡');
  await sleep(800);
  const res = await ev(`(() => { const s = JSON.parse(localStorage.getItem('infalsus_solver_v1')); const d = s.deck.craft.done['機靈的朋友']; return { progress: document.getElementById('craftProgress').textContent, cands: d && d.cands.length, packed: !!(d && d.z), tasks: d && Object.keys(d.tasks || {}).length, partial: !!(d && d.partial), native: !!(window.__DESKTOP) }; })()`);
  console.log('原生引擎製卡：' + JSON.stringify(res));
  if (!res.cands || !res.tasks || res.partial) throw new Error('製卡結果不對');
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir || '.', 'desktop_test.png'), Buffer.from(shot.data, 'base64'));
  console.log('通過');
  ws.close();
})().catch((e) => { console.error('失敗：' + e.message); try { ws && ws.close(); } catch (e2) { /* 關掉而已 */ } process.exitCode = 1; });
