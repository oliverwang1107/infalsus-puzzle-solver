'use strict';
/*
 * 用 headless Chrome（全新設定檔）開建好的網頁、載入一份「全部資料」，匯出編組推薦用的輸入（卡池、對手、設定、已存對手）。
 *   node test/deck_inputs_export.js <infalsus_solver.html> <全部資料.json> <輸出.json> [除錯埠 9457]
 * 設定檔放在輸出檔旁邊的暫存資料夾，結束就刪；不會碰任何真的存檔。
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const [html, dataFile, outFile, portS] = process.argv.slice(2);
const PORT = +(portS || 9457);
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find((f) => fs.existsSync(f));
const profile = fs.mkdtempSync(path.join(path.dirname(path.resolve(outFile)), 'chrome-profile-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ws, seq = 0; const pending = new Map();
const send = (method, params) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params: params || {} })); });
async function ev(expr) { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text); return r.result.value; }
(async () => {
  const chrome = cp.spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile, '--no-first-run', '--allow-file-access-from-files', 'about:blank'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) { try { await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json(); break; } catch (e) { await sleep(200); } }
    const tgt = await (await fetch('http://127.0.0.1:' + PORT + '/json/new?about:blank', { method: 'PUT' })).json();
    ws = new WebSocket(tgt.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.method === 'Page.javascriptDialogOpening') { send('Page.handleJavaScriptDialog', { accept: true }); return; } if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); if (d.error) p.reject(new Error(d.error.message)); else p.resolve(d.result); } };
    await send('Page.enable'); await send('Runtime.enable');
    await send('Page.navigate', { url: 'file:///' + path.resolve(html).replace(/\\/g, '/') });
    for (let i = 0; i < 100; i++) { await sleep(200); if (await ev('document.readyState === "complete" && !!window.__app')) break; }
    const data = fs.readFileSync(dataFile, 'utf8');
    await ev('(__app.load(' + data + '), true)');
    await sleep(500);
    const inputs = await ev('__app.deckInputs()');
    fs.writeFileSync(outFile, JSON.stringify(inputs));
    console.log('卡池 ' + inputs.cards.length + ' 張、已存對手 ' + inputs.oppTeams.length + ' 組、我有的特性 ' + ((inputs.opts.auto && inputs.opts.auto.traits.length) || 0) + ' 種 → ' + outFile);
  } finally {
    try { ws && ws.close(); } catch (e) { /* 關掉 */ }
    chrome.kill(); await sleep(800);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* 暫存 */ }
  }
})().catch((e) => { console.error('失敗：' + e.message); process.exitCode = 1; });
