'use strict';
/*
 * 自動製卡的端對端檢查（要 Chrome；不在 npm test 裡）：舊版產生的製卡結果 → 新版讀進來接著做、中途停掉再重開、接著找最佳、
 * 推薦編組與「看怎麼擺」。全程在一個全新的 Chrome 設定檔裡，用內建的兩張小配方、每種做法 1 秒，不碰任何真的存檔。
 *
 *   node test/craft_ui_check.js <舊版 infalsus_solver.html> <新版 infalsus_solver.html> <輸出資料夾> [除錯埠 9450]
 *   舊版：git archive <舊 commit> | tar -x -C 某資料夾 && cd 某資料夾 && node build.js
 * 輸出資料夾：截圖（craft_old.png、craft_new_*.png、view.png）、各階段的製卡結果 JSON。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const os = require('os');
const [oldHtml, newHtml, outDir, portS] = process.argv.slice(2);
if (!oldHtml || !newHtml || !outDir) { console.error('用法見檔頭'); process.exit(2); }
const PORT = +(portS || 9450);
fs.mkdirSync(outDir, { recursive: true });
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((f) => fs.existsSync(f));
const profile = fs.mkdtempSync(path.join(outDir, 'chrome-profile-'));
const fileUrl = (f) => 'file:///' + path.resolve(f).replace(/\\/g, '/');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const A = '機靈的朋友', B = '天之枷地之鎖';
let ws, seq = 0; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('頁面裡出錯：' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  return r.result.value;
}
async function waitFor(expr, ms, what) { const t0 = Date.now(); for (;;) { if (await ev(expr)) return; if (Date.now() - t0 > ms) throw new Error('等太久：' + what); await sleep(200); } }
async function nav(url) { await send('Page.navigate', { url }); await sleep(300); await waitFor('document.readyState === "complete" && !!window.__app', 20000, '載入 ' + url); }
async function shot(name, sel) {
  if (sel) await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (e) e.scrollIntoView({ block: 'start' }); return true; })()`);
  await sleep(300);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(outDir, name), Buffer.from(r.data, 'base64'));
}
// 推薦要按「開始推薦／重新計算」才算（在對戰推薦分頁）
const pressRun = () => ev(`(() => { document.querySelector('[data-dtab="battle"]').click(); const b = document.getElementById('btnDeckRun'); if (!b.disabled) b.click(); return true; })()`);
const stored = () => ev('JSON.parse(localStorage.getItem("infalsus_solver_v1") || "null")');
const cardKey = (c) => [c.color, c.atk, c.def, c.slots, c.rl, c.rr, c.goal, JSON.stringify(c.v)].join('|');
function checkPrefix(old, now, what) {
  for (const name of Object.keys(old)) {
    const a = old[name].cands, b = now[name] && now[name].cands;
    if (!b) throw new Error(what + '：「' + name + '」的結果不見了');
    if (b.length < a.length) throw new Error(what + '：「' + name + '」的卡變少了 ' + a.length + ' → ' + b.length);
    a.forEach((c, k) => { if (cardKey(c) !== cardKey(b[k])) throw new Error(what + '：「' + name + '」第 ' + k + ' 張被換掉了'); if (c.status === 'proved' && b[k].status !== 'proved') throw new Error(what + '：第 ' + k + ' 張的已證明不見了'); });
  }
}
const log = (...a) => console.log(...a);

(async () => {
  const chrome = cp.spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--window-size=1400,1000', '--no-first-run', '--no-default-browser-check', '--allow-file-access-from-files', 'about:blank'], { stdio: 'ignore' });
  try {
    if (os.platform() === 'win32') cp.spawnSync('powershell', ['-NoProfile', '-Command', `Get-Process -Id ${chrome.pid} | ForEach-Object { $_.PriorityClass = 'Idle' }`]);
    let ver; for (let i = 0; i < 50 && !ver; i++) { try { ver = await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json(); } catch (e) { await sleep(200); } }
    const tgt = await (await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank', { method: 'PUT' })).json();
    ws = new WebSocket(tgt.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => { const d = JSON.parse(m.data);
      if (d.method === 'Page.javascriptDialogOpening') { send('Page.handleJavaScriptDialog', { accept: true }); return; } // 「載入會取代目前的板子」之類的確認框：按確定
      if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); if (d.error) p.reject(new Error(d.error.message)); else p.resolve(d.result); } };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });

    // ---- 1) 舊版：兩張小配方（補上等級、主色、特性格／範圍、轉色），每種做法 1 秒，做完
    await nav(fileUrl(oldHtml));
    await ev(`(() => {
      const st = JSON.parse(JSON.stringify(__app.state));
      const B = JSON.parse(document.getElementById('presets-json').textContent).recipes;
      const pick = (name, color, traits) => { const r = JSON.parse(JSON.stringify(B.find((x) => x.name === name))); delete r.name; r.level = 5; r.color = color; r.zv.forEach((z, i) => Object.assign(z, traits[i] || {})); return r; };
      st.recipes = {};
      st.recipes[${JSON.stringify(A)}] = pick(${JSON.stringify(A)}, 0, [{ slot: 1 }, { rl: 1 }, { rr: 1, turn: true }, { slot: 1 }]);
      st.recipes[${JSON.stringify(B)}] = pick(${JSON.stringify(B)}, 0, [{ slot: 1, turn: true }, { rl: 1 }, { rr: 1 }, { slot: 1 }, { rl: 1, rr: 1 }, { slot: 1, turn: true }, {}, {}, {}, {}, { rr: 1, turn: true }]);
      st.deck.craft = Object.assign(st.deck.craft || {}, { time: 1, minLevel: 4, skip: {}, done: {}, planned: {} });
      for (const r of B) if (r.name !== ${JSON.stringify(A)} && r.name !== ${JSON.stringify(B)}) st.deck.craft.skip[r.name] = true;
      st.deck.opp = [[1, 7300, 2700, '餘波攻擊 III'], [2, 6800, 3400, '外圍增強 III'], [0, 5400, 5300, '迴響攻擊 III'], [3, 2400, 9400, '外部增強 III'], [4, 1900, 10200, '突入攻擊 III']].map(([color, atk, def, t]) => ({ color, atk, def, rl: 1, rr: 1, traits: [t] }));
      st.deck.level = 5;
      __app.load(st); return true; })()`);
    await ev(`document.getElementById('btnDeck').click(), true`);
    await ev(`document.getElementById('btnCraftRun').click(), true`);
    await waitFor(`!document.getElementById('btnCraftRun').disabled && /製卡完成/.test(document.getElementById('craftProgress').textContent)`, 300000, '舊版製卡');
    await sleep(500);
    const old = (await stored()).deck.craft.done;
    fs.writeFileSync(path.join(outDir, 'done_old.json'), JSON.stringify(old, null, 1));
    log('舊版：' + Object.entries(old).map(([n, d]) => n + ' ' + d.cands.length + ' 張（已證明 ' + d.cands.filter((c) => c.status === 'proved').length + '）').join('、') + '；' + await ev(`document.getElementById('craftProgress').textContent`));
    if (Object.keys(old).length !== 2 || Object.values(old).some((d) => d.tasks)) throw new Error('舊版的結果不對');
    await shot('craft_old.png', '#craftList');

    // ---- 2) 新版讀同一份存檔：舊結果照樣有效、看得出是舊版結果
    await nav(fileUrl(newHtml));
    const s1 = await stored();
    checkPrefix(old, s1.deck.craft.done, '新版讀進來');
    await ev(`document.getElementById('btnDeck').click(), true`);
    await pressRun();
    await waitFor(`!document.getElementById('deckResult').classList.contains('busy') && /要製作/.test(document.getElementById('deckResult').textContent)`, 30000, '推薦編組（舊結果）');
    const rows1 = await ev(`[...document.querySelectorAll('#craftList .craftrow')].filter((r) => !r.classList.contains('off')).map((r) => r.querySelector('.craft-name').textContent + '｜' + r.querySelector('.craft-res').textContent)`);
    log('新版讀進舊結果：' + rows1.join('／'));
    await shot('craft_new_1_old_results.png', '#craftList');

    // ---- 3) 開始製卡（細緻攻防取捨）→ 中途停掉 → 重開
    await ev(`document.getElementById('btnCraftRun').click(), true`);
    await waitFor(`(() => { const m = /已解 ([0-9]+) 次/.exec(document.getElementById('craftProgress').textContent); return (m && +m[1] >= 5) || !document.getElementById('btnCraftRun').disabled; })()`, 120000, '開始解題');
    await ev(`document.getElementById('btnCraftStop').click(), true`);
    await waitFor(`!document.getElementById('btnCraftRun').disabled`, 30000, '停止');
    await sleep(600);
    const s2 = (await stored()).deck.craft.done;
    checkPrefix(old, s2, '停掉之後');
    const part = Object.entries(s2).map(([n, d]) => n + ' ' + d.cands.length + ' 張、紀錄 ' + Object.keys(d.tasks || {}).length + ' 題' + (d.partial ? '（做到一半）' : ''));
    log('開始製卡、解了幾題後停掉：' + part.join('、') + '；' + await ev(`document.getElementById('craftProgress').textContent`));
    if (!Object.values(s2).some((d) => d.partial)) throw new Error('沒測到做到一半（太快做完了）');
    await shot('craft_new_2_stopped.png', '#craftList');
    await nav(fileUrl(newHtml)); // 關掉再開
    const s3 = (await stored()).deck.craft.done;
    checkPrefix(s2, s3, '重開之後');
    for (const n of Object.keys(s2)) if (JSON.stringify(s2[n].tasks) !== JSON.stringify(s3[n].tasks)) throw new Error('重開之後題目紀錄變了：' + n);
    await ev(`document.getElementById('btnDeck').click(), true`);
    await ev(`document.getElementById('btnCraftRun').click(), true`);
    await waitFor(`!document.getElementById('btnCraftRun').disabled && /製卡完成/.test(document.getElementById('craftProgress').textContent)`, 600000, '接著做完');
    await sleep(600);
    const s4 = (await stored()).deck.craft.done;
    checkPrefix(s2, s4, '接著做完'); checkPrefix(old, s4, '接著做完（對舊版）');
    for (const [n, d] of Object.entries(s4)) { if (d.partial || !d.fine) throw new Error('沒標成做完：' + n); for (const [k, r] of Object.entries(s2[n].tasks || {})) if ((r.st === 'proved' || r.st === 'none') && d.tasks[k].n !== r.n) throw new Error('已證明的題目被重解：' + k); }
    log('重開後接著做完：' + Object.entries(s4).map(([n, d]) => n + ' ' + d.cands.length + ' 張（舊版 ' + old[n].cands.length + '）、紀錄 ' + Object.keys(d.tasks).length + ' 題').join('、') + '；' + await ev(`document.getElementById('craftProgress').textContent`));
    await pressRun();
    await waitFor(`!document.getElementById('deckResult').classList.contains('busy') && /要製作/.test(document.getElementById('deckResult').textContent)`, 30000, '推薦編組（新結果）');
    await shot('craft_new_3_done.png', '#craftList');
    // 再按一次：全部做完了，應該什麼都不做
    await ev(`document.getElementById('btnCraftRun').click(), true`);
    await sleep(800);
    log('做完後再按開始製卡：' + await ev(`document.getElementById('toast').textContent`));

    // ---- 4) 接著找最佳：跑一下就停，卡不能少
    await ev(`document.getElementById('btnCraftMore').click(), true`);
    await sleep(4000);
    await ev(`document.getElementById('btnCraftStop').click(), true`);
    await waitFor(`!document.getElementById('btnCraftRun').disabled`, 60000, '停止接著找最佳');
    await sleep(600);
    const s5 = (await stored()).deck.craft.done;
    checkPrefix(s4, s5, '接著找最佳之後');
    log('接著找最佳 4 秒後停掉：' + await ev(`document.getElementById('craftProgress').textContent`));
    fs.writeFileSync(path.join(outDir, 'done_new.json'), JSON.stringify(s5, null, 1));
    await shot('craft_new_4_more.png', '.deck-sec:nth-of-type(3)');

    // ---- 5) 推薦編組裡的「看怎麼擺」
    await pressRun();
    await waitFor(`!document.getElementById('deckResult').classList.contains('busy') && !!document.querySelector('#deckResult button.view')`, 30000, '推薦編組');
    await shot('deck_result.png', '#deckResult');
    await ev(`document.querySelector('#deckResult button.view').click(), true`);
    await sleep(1500);
    const view = await ev(`({ modal: document.getElementById('deckPage').hidden, label: (__app.runs[0] || {}).label, pieces: ((__app.runs[0] || {}).r || {}).pieces ? __app.runs[0].r.pieces.length : 0 })`);
    log('看怎麼擺：' + JSON.stringify(view));
    if (!view.modal || !/自動製卡/.test(view.label || '') || !view.pieces) throw new Error('看怎麼擺不對');
    await shot('view.png');

    // ---- 6) 這個瀏覽器的 localStorage 實際上限（字數），存檔壓縮前後的大小
    await sleep(800);
    const quota = await ev(`(() => { const used = localStorage.getItem('infalsus_solver_v1').length; let lo = 0, hi = 16e6; while (hi - lo > 2000) { const mid = Math.floor((lo + hi) / 2); try { localStorage.setItem('__q', 'x'.repeat(mid)); lo = mid; } catch (e) { hi = mid; } } localStorage.removeItem('__q'); return { used, free: lo, total: used + lo, unpacked: JSON.stringify(__app.state).length }; })()`);
    log('localStorage：上限約 ' + quota.total.toLocaleString() + ' 字；這份存檔壓縮後 ' + quota.used.toLocaleString() + ' 字（不壓縮是 ' + quota.unpacked.toLocaleString() + ' 字）');

    // ---- 7) 存檔失敗要一直看得見，存成功才消失
    const good = await ev(`localStorage.getItem('infalsus_solver_v1')`);
    await ev(`(() => { const free = ${quota.free}; localStorage.setItem('__q', 'x'.repeat(free - 100)); return true; })()`);
    await ev(`(__app.load(Object.assign({}, __app.state, { __big: 'y'.repeat(50000) })), true)`);
    await sleep(800);
    const fail1 = await ev(`(() => { const b = document.getElementById('saveFail'); return b && !b.hidden ? b.textContent : ''; })()`);
    if (!fail1) throw new Error('存檔失敗卻沒有顯示');
    await shot('save_fail.png');
    await ev(`(() => { localStorage.removeItem('__q'); const st = Object.assign({}, __app.state); delete st.__big; __app.load(st); return true; })()`);
    await sleep(800);
    const fail2 = await ev(`(() => { const b = document.getElementById('saveFail'); return b && !b.hidden ? b.textContent : ''; })()`);
    if (fail2) throw new Error('存成功了警示還在：' + fail2);
    log('存檔失敗：顯示「' + fail1.slice(0, 40) + '…」，空間清出來再存一次就消失 ✓');

    // ---- 8) 存檔讀不出來時不能被蓋掉
    const now = await ev(`localStorage.getItem('infalsus_solver_v1')`);
    await ev(`(localStorage.setItem('infalsus_solver_v1', '{壞掉的存檔'), true)`);
    await nav(fileUrl(newHtml));
    await sleep(1500);
    await ev(`(document.getElementById('btnDeck').click(), true)`); await sleep(800);
    const after = await ev(`localStorage.getItem('infalsus_solver_v1')`);
    const warn = await ev(`(() => { const b = document.getElementById('saveFail'); return b && !b.hidden ? b.textContent : ''; })()`);
    if (after !== '{壞掉的存檔') throw new Error('讀不出來的存檔被蓋掉了');
    if (!warn) throw new Error('讀不出存檔卻沒有警示');
    await send('Runtime.evaluate', { expression: 'localStorage.setItem("infalsus_solver_v1", ' + JSON.stringify(now) + ')' });
    log('存檔讀不出來：沒有被蓋掉、畫面上有警示 ✓');
    void good;
    log('全部通過');
  } catch (e) {
    console.error('失敗：' + e.message);
    try { await shot('fail.png'); } catch (e2) { /* 截不到就算了 */ }
    process.exitCode = 1;
  } finally {
    try { ws && ws.close(); } catch (e) { /* 關掉而已 */ }
    chrome.kill();
    await sleep(800);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 暫存的設定檔 */ }
  }
})();
