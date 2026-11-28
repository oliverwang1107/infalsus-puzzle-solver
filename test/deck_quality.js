'use strict';
/*
 * 編組搜尋的品質比較（同一份卡池、同一批對手）：JS 4 秒（現在的做法，跑幾次看穩不穩）、原生 CPU、原生 GPU、JS＋GPU 合併（桌面版實際的做法）。
 * 原生找到的編組都用 JS 的 simulate 重算（DeckOpt.mergeAuto）才比，主要目標＝rankOf 的前兩項（級別、剩血‰或扣血）。
 *   node test/deck_quality.js <deck_inputs.json> <InFalsusDeck.exe> [毫秒 4000] [JS 次數 3] [倍數 1,20,40x20（攻擊×防禦）]
 * 對手：目前編輯中的那組＋已存的對手（各乘上倍數；倍數 1＝原樣）。原樣常常已經打贏＋剩血 100%（主要目標到頂），看不出差別，所以要調強。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const D = require('../src/deck.js');
const TRAITS = require('../data/traits.json');
const [inFile, exe, msS, repS, scaleS] = process.argv.slice(2);
const MS = +(msS || 4000), REPS = +(repS || 3);
// 倍數：「A」＝對手攻擊 ×A；「AxD」＝攻擊 ×A、防禦 ×D
const SCALES = (scaleS || '1,20,40x20').split(',').map((x) => { const [a, d] = x.split('x').map(Number); return { a: a || 1, d: d || 1, label: x }; });
const BOSS = require('../data/boss_traits.json').traits;
const catalog = {}; for (const t of TRAITS.traits) catalog[t.name] = t; for (const t of BOSS) catalog[t.name] = t;
const inp = JSON.parse(fs.readFileSync(inFile, 'utf8'));
const opts0 = Object.assign({}, inp.opts, { catalog }); opts0.auto = Object.assign({}, opts0.auto, { timeMs: MS });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deck-quality-'));
const cmp = (a, b) => { for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] || 0) - (b[i] || 0); if (d > 1e-6) return 1; if (d < -1e-6) return -1; } return 0; };
const prim = (k) => k.slice(0, 2);
const fmt = (k) => (k[0] === 2 ? '打贏・剩血 ' + (k[1] / 10).toFixed(1) + '%・扣血 ' + Math.round(k[2]).toLocaleString() : k[0] === 1 ? '沒打贏・扣血 ' + Math.round(k[1]).toLocaleString() : '撐不住・剩血 ' + Math.round(k[1]).toLocaleString());
const deckSig = (res) => (res && res.best ? res.best.picks.map((p) => (p ? (p.card.recipe || p.card.name) + '/' + p.color : '-')).join(' ') : '');
function native(cards, opp, opts, mode, seed) {
  const ni = D.nativeInput(cards, opp, opts); if (!ni.ok) return ni.reason ? { err: '沒用原生：' + ni.reason } : null;
  const f = path.join(tmp, 'in.txt'); fs.writeFileSync(f, ni.text);
  const t0 = Date.now(); const r = cp.spawnSync(exe, [f, String(MS), mode, String(os.cpus().length), String(seed), '24'], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) return { err: r.stderr || String(r.status) };
  const lines = r.stdout.split('\n');
  const eng = (/^E (\w+) (.*)$/m.exec(r.stdout) || [])[1], name = (/^E (\w+) (.*)$/m.exec(r.stdout) || [])[2];
  const z = (lines.find((l) => l.startsWith('Z ')) || 'Z 0 0').split(' ');
  const states = lines.filter((l) => l.startsWith('D ')).map((l) => D.nativeDecode(cards, opp, opts, ni.ctx, l)).filter(Boolean);
  return { states, eng, name, evals: +z[1], ms: Date.now() - t0 };
}
// 內建範本對手（REFLECT・EVO 5；app.template.html 的 OPP_TEMPLATE）
const TEMPLATE = [[1, 7300, 2700, '餘波攻擊 III'], [2, 6800, 3400, '外圍增強 III'], [0, 5400, 5300, '迴響攻擊 III'], [3, 2400, 9400, '外部增強 III'], [4, 1900, 10200, '突入攻擊 III']].map(([color, atk, def, t]) => ({ color, atk, def, rl: 1, rr: 1, traits: [t] }));
// 截圖的 Boss（EVO 6；綠紫黃紅藍 各 9700／68700）＋四個 Boss 技能。技能放在哪一格、範圍多少是假設（截圖看不出來）
const BOSS_OPP = [[2, '三重終幕爆發'], [4, '飛揚跋扈'], [1, '明銳對焦'], [0, '範圍色彩隔離：紅色'], [3, null]].map(([color, t]) => ({ color, atk: 9700, def: 68700, rl: 1, rr: 1, traits: t ? [t] : [] }));
const cases = [{ name: '目前的對手', opp: inp.opp, level: opts0.level }, { name: '範本對手 REFLECT', opp: TEMPLATE, level: 5 }, { name: '截圖 Boss＋Boss 技能（位置假設）', opp: BOSS_OPP, level: 6 }].concat((inp.oppTeams || []).map((t) => ({ name: t.name, opp: t.opp, level: t.level })));
const sum = { gpuBetter: 0, gpuSame: 0, gpuWorse: 0, mergedBetter: 0, mergedWorse: 0, cpuBetter: 0, cpuWorse: 0, n: 0, jsUnstable: 0 };
console.log('卡池 ' + inp.cards.length + ' 張、每次 ' + MS + ' ms、JS 跑 ' + REPS + ' 次；對手 ' + cases.length + ' 組 × 倍數 ' + SCALES.map((x) => x.label).join('／'));
for (const c of cases) for (const sc of SCALES) {
  const opp = c.opp.map((o) => Object.assign({}, o, { atk: o.atk === '' ? '' : Math.round((+o.atk || 0) * sc.a), def: o.def === '' ? '' : Math.round((+o.def || 0) * sc.d) }));
  const opts = Object.assign({}, opts0, { level: c.level });
  const js = []; for (let i = 0; i < REPS; i++) { const p = i ? inp.cards.slice().sort(() => Math.random() - 0.5) : inp.cards; js.push(D.optimize(p, opp, opts)); }
  const jsKeys = js.map((r) => D.rankOf(r.best, opts));
  let jsBest = 0; jsKeys.forEach((k, i) => { if (cmp(k, jsKeys[jsBest]) > 0) jsBest = i; });
  const sigs = new Set(js.map(deckSig));
  const g = native(inp.cards, opp, opts, 'gpu', 1), u = native(inp.cards, opp, opts, 'cpu', 2);
  const gRes = g && g.states ? D.mergeAuto(inp.cards, opp, opts, null, g.states) : null, uRes = u && u.states ? D.mergeAuto(inp.cards, opp, opts, null, u.states) : null;
  const mRes = g && g.states ? D.mergeAuto(inp.cards, opp, opts, js[0].raw, g.states) : null;
  const kG = gRes && gRes.best ? D.rankOf(gRes.best, opts) : [-1], kU = uRes && uRes.best ? D.rankOf(uRes.best, opts) : [-1], kM = mRes && mRes.best ? D.rankOf(mRes.best, opts) : [-1];
  const k0 = jsKeys[0]; sum.n++;
  const cg = cmp(prim(kG), prim(k0)); if (cg > 0) sum.gpuBetter++; else if (cg < 0) sum.gpuWorse++; else sum.gpuSame++;
  const cu = cmp(prim(kU), prim(k0)); if (cu > 0) sum.cpuBetter++; else if (cu < 0) sum.cpuWorse++;
  const cm = cmp(kM, k0); if (cm > 0) sum.mergedBetter++; else if (cm < 0) sum.mergedWorse++;
  if (sigs.size > 1) sum.jsUnstable++;
  console.log('■ ' + c.name + ' ×' + sc.label + '（EVO ' + c.level + '）');
  jsKeys.forEach((k, i) => console.log('   JS #' + i + '      ' + fmt(k) + (i === jsBest ? '  ← JS 最好' : '')));
  console.log('   JS 推薦的五張：' + sigs.size + ' 種不同組合');
  console.log('   GPU        ' + (gRes ? fmt(kG) + '（' + (g.eng || '?') + ' ' + (g.name || '') + '、評估 ' + (g.evals || 0).toLocaleString() + ' 組）' : '失敗 ' + (g && g.err)));
  console.log('   CPU        ' + (uRes ? fmt(kU) + '（評估 ' + (u.evals || 0).toLocaleString() + ' 組）' : '失敗 ' + (u && u.err)));
  console.log('   JS＋GPU 合併 ' + (mRes ? fmt(kM) + (cm > 0 ? '  ← 比 JS #0 好' : cm < 0 ? '  ← 比 JS #0 差（不應該）' : '') : '-'));
}
console.log('\n共 ' + sum.n + ' 題（主要目標＝級別＋剩血‰／扣血）：GPU 單獨比 JS #0 好 ' + sum.gpuBetter + '、一樣 ' + sum.gpuSame + '、差 ' + sum.gpuWorse +
  '；CPU 單獨好 ' + sum.cpuBetter + '、差 ' + sum.cpuWorse + '；合併（含扣血）比 JS #0 好 ' + sum.mergedBetter + '、差 ' + sum.mergedWorse + '；JS 三次推薦不同五張的 ' + sum.jsUnstable + ' 題');
fs.rmSync(tmp, { recursive: true, force: true });
