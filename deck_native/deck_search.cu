// 編組搜尋的原生版（桌面版的 InFalsusDeck.exe）：有 NVIDIA 顯卡用 GPU（CUDA），沒有就用 CPU 多執行緒；兩邊是同一份程式碼。
// 搜尋的事和 src/deck.js 的 optimizeAuto 一樣：挑哪些卡（每個配方最多一張）、放第幾格、空的特性格裝什麼、flex 卡的左右範圍。
// 模擬照搬 src/deck.js 的 simulate（逐組比對見 test/deck_native.test.js），名次照 rankOf。
// 這裡只負責「找」：回傳最好的幾組，桌面版再用 JS 的 simulate 重算、和 JS 自己的結果合併（DeckOpt.mergeAuto）。結果是近似，不是證明。
//
//   InFalsusDeck.exe <輸入檔> <毫秒> <auto|gpu|cpu> <執行緒數> <亂數種子> [回傳幾組]
//   輸入：DeckOpt.nativeInput 產生的純數字文字。輸出（一行一筆）：
//     E gpu <顯卡名稱>｜E cpu <執行緒數>      用哪個引擎
//     P <毫秒> <評估次數> <級別> <剩血‰或扣血>   進度（約每秒）
//     D <級別> <主要> <次要> | 選項,特性,特性,特性,左,右; …（五格，-1＝空）
//     Z <評估次數> <毫秒>                       結束
#include <cstdio>
#include <cstdarg>
#include <cstdlib>
#include <cstdint>
#include <cstring>
#include <cmath>
#include <vector>
#include <thread>
#include <chrono>
#include <algorithm>
#include <string>
#include <mutex>
#include <cuda_runtime.h>

#define HD __host__ __device__ __forceinline__
#define MAXTR 1024
#define MAXOPT 4096
#define MAXHAVE 128
#define OPP_T 12
#define LOCK_T 3
#define FREE_T 3

enum { T_PS, T_PE, T_PSE, T_IN, T_OUT, T_RENTER, T_REXIT, T_RPS, T_RPE, T_INR, T_OUTR };
// 效果種類（src/deck.js 的 KINDS 順序）
enum { K_ATKUP, K_DEFUP, K_ATKDN, K_DEFDN, K_DMG, K_HEAL, K_CRIT, K_ZERO };
#define MAXEFF 4
struct Eff { int kind, target; double v; int times, color; }; // target：0＝自己方、1＝對手方
struct Trait { int trig, base, ne; Eff e[MAXEFF]; };              // 一個技能（名稱沿用 Trait）
struct Opt { int key, color; double atk, def; int free, rl, rr, frl, frr, nl; int lk[LOCK_T]; };
struct OppC { int color; double atk, def; int rl, rr, nt; int t[OPP_T]; };
struct Prob {
  double level, pct, near, brk, minHp; int mul, prio, dup, filled; double foeExtra, minLow; // prio: 0 damage first, 1 keep HP, 2 safest
  int nTr, nHave, nOpt, nKeys;
  Trait tr[MAXTR]; int have[MAXHAVE]; OppC opp[5]; Opt opt[MAXOPT];
};
struct Slot { short o; signed char t[FREE_T]; signed char rl, rr; };
struct Deck { Slot s[5]; };
struct Key { unsigned long long a, b; };

HD bool keyGt(const Key& x, const Key& y) { return x.a > y.a || (x.a == y.a && x.b > y.b); }
HD bool keyGe(const Key& x, const Key& y) { return x.a > y.a || (x.a == y.a && x.b >= y.b); }
template <typename T> HD T mn(T a, T b) { return b < a ? b : a; }
template <typename T> HD T mx(T a, T b) { return a < b ? b : a; }
HD bool isColor(int c) { return c >= 0 && c < 5; }
HD int beats(int c) { return c == 0 ? 2 : c == 1 ? 3 : c == 2 ? 4 : c == 3 ? 0 : 1; } // 紅→綠→紫→黃→藍→紅
HD bool advantage(int a, int b) { return isColor(a) && isColor(b) && beats(a) == b; }
HD bool isDuring(int t) { return t == T_IN || t == T_OUT || t == T_INR || t == T_OUTR; }
HD bool activeDuring(int t, int p, int i, int lo, int hi) {
  if (t == T_IN) return p == i;
  if (t == T_OUT) return p != i;
  if (t == T_INR) return p >= lo && p <= hi;
  if (t == T_OUTR) return p < lo || p > hi;
  return false;
}
HD bool firesAt(int t, int p, bool st, int i, int lo, int hi) {
  if (st) return (t == T_PS && p == i) || (t == T_PSE && p == i) || (t == T_RENTER && p == lo) || (t == T_RPS && p >= lo && p <= hi);
  return (t == T_PE && p == i) || (t == T_PSE && p == i) || (t == T_REXIT && p == hi) || (t == T_RPE && p >= lo && p <= hi);
}
HD double join(double acc, double v, int mul) { return mul ? acc * (1.0 + v / 100.0) : acc + v / 100.0; }
HD unsigned long long ordD(double x) { unsigned long long b; memcpy(&b, &x, 8); return (b >> 63) ? ~b : (b | 0x8000000000000000ull); }

// 一格的特性清單（指定的＋自由格挑的，照 deck.js make 的順序）
HD int slotTraits(const Prob& P, const Slot& s, int* out) {
  const Opt& o = P.opt[s.o]; int n = 0;
  for (int k = 0; k < o.nl; k++) out[n++] = o.lk[k];
  for (int j = 0; j < o.free; j++) if (s.t[j] >= 0) out[n++] = P.have[s.t[j]];
  return n;
}

// src/deck.js 的 simulate ＋ rankOf → 名次鍵（大的好；先比 a 再比 b）
HD Key evalDeck(const Prob& P, const Deck& D, double* out = nullptr) {
  const double EMPTY = 100.0, ADV = 1.25;
  int kinds = 0; double myAdv[5], foeAdv[5];
  int myT[5][LOCK_T + FREE_T], myN[5], lo[5], hi[5], flo[5], fhi[5], col[5];
  for (int i = 0; i < 5; i++) {
    const Slot& s = D.s[i]; bool has = s.o >= 0;
    int mc = has ? P.opt[s.o].color : -1, fc = P.opp[i].color; col[i] = mc;
    if (has && isColor(mc)) kinds |= 1 << mc;
    myAdv[i] = has && advantage(mc, fc) ? ADV : 1.0;
    foeAdv[i] = has && advantage(fc, mc) ? ADV : 1.0;
    myN[i] = has ? slotTraits(P, s, myT[i]) : 0;
    lo[i] = has ? mx(0, i - (int)s.rl) : 0; hi[i] = has ? mn(4, i + (int)s.rr) : 0;
    flo[i] = mx(0, i - P.opp[i].rl); fhi[i] = mn(4, i + P.opp[i].rr);
  }
  int nk = ((kinds >> 0) & 1) + ((kinds >> 1) & 1) + ((kinds >> 2) & 1) + ((kinds >> 3) & 1) + ((kinds >> 4) & 1);
  double K = (1.0 + P.pct * nk / 100.0) * (1.0 + P.level * 0.01);
  double baseA = 0, baseD = 0, foeA = 0, foeD = 0;
  for (int i = 0; i < 5; i++) {
    bool has = D.s[i].o >= 0;
    double a = (has ? P.opt[D.s[i].o].atk : EMPTY) * myAdv[i], d = (has ? P.opt[D.s[i].o].def : EMPTY) * myAdv[i];
    baseA += a; baseD += d;
    const OppC& o = P.opp[i]; bool oh = o.atk > 0 || o.def > 0;
    foeA += (oh ? o.atk : EMPTY) * foeAdv[i]; foeD += (oh ? o.def : EMPTY) * foeAdv[i];
  }
  baseA *= K; baseD *= K;
  double brk = mn(1.0, P.brk / 100.0), near = mn(1.0 - brk, P.near / 100.0), exact = 1.0 - brk - near;
  double hp[2] = { baseD, foeD }, maxHp[2] = { baseD, foeD }, minMe = baseD;
  const double foeX = 1.0 + P.foeExtra / 100.0;
  const int mul = P.mul;
  for (int p = 0; p < 5; p++) {
    // 1. 這個階段持續中的效果：m[x] 是 x 方（0 我方、1 對手）身上的倍率
    double atkUp[2] = { 1, 1 }, defUp[2] = { 1, 1 }, atkDn[2] = { 1, 1 }, defDn[2] = { 1, 1 }, crit[2] = { 1, 1 }; bool zero[2] = { false, false };
    for (int side = 0; side < 2; side++) for (int i = 0; i < 5; i++) {
      int n = side ? P.opp[i].nt : myN[i]; int l = side ? flo[i] : lo[i], hh = side ? fhi[i] : hi[i];
      for (int k = 0; k < n; k++) {
        const Trait& t = P.tr[side ? P.opp[i].t[k] : myT[i][k]];
        if (!isDuring(t.trig) || !activeDuring(t.trig, p, i, l, hh)) continue;
        for (int q = 0; q < t.ne; q++) {
          const Eff& e = t.e[q]; int tg = e.target == 0 ? side : 1 - side;
          if (e.kind == K_ATKUP) atkUp[tg] = join(atkUp[tg], e.v, mul);
          else if (e.kind == K_DEFUP) defUp[tg] = join(defUp[tg], e.v, mul);
          else if (e.kind == K_ATKDN) atkDn[tg] = join(atkDn[tg], e.v, mul);
          else if (e.kind == K_DEFDN) defDn[tg] = join(defDn[tg], e.v, mul);
          else if (e.kind == K_CRIT) crit[tg] = join(crit[tg], e.v, mul);
          else if (e.kind == K_ZERO) { int c = tg == 1 ? P.opp[p].color : (D.s[p].o >= 0 ? col[p] : -99); if (tg == 0 && D.s[p].o < 0) zero[0] = true; else if (c != e.color) zero[tg] = true; }
        }
      }
    }
    double atkMod[2] = { zero[0] ? 0.0 : atkUp[0] / atkDn[0], zero[1] ? 0.0 : atkUp[1] / atkDn[1] };
    double atkNow = baseA * atkMod[0], fAtkNow = foeA * atkMod[1];
    double onSide[2] = { defDn[0] / defUp[0], defDn[1] / defUp[1] };
    for (int s = 0; s < 3; s += 2) {
      bool atStart = s == 0;
      if (s == 2) {
        double nd = atkNow * onSide[1] / 5.0 * (exact + 0.5 * near) * 1.0;
        double nt = fAtkNow * onSide[0] / 5.0 * (exact + near + 5.0 * brk * crit[1]) * foeX;
        hp[1] -= nd; hp[0] -= nt; if (hp[0] < minMe) minMe = hp[0];
      }
      // 2／4. 瞬間效果：兩邊的傷害全部先算，再回血（HP ≤ 0 回不了）
      double dmg[2] = { 0, 0 }, heal[2] = { 0, 0 };
      for (int side = 0; side < 2; side++) for (int i = 0; i < 5; i++) {
        int n = side ? P.opp[i].nt : myN[i]; int l = side ? flo[i] : lo[i], hh = side ? fhi[i] : hi[i];
        for (int k = 0; k < n; k++) {
          const Trait& t = P.tr[side ? P.opp[i].t[k] : myT[i][k]];
          if (isDuring(t.trig) || !firesAt(t.trig, p, atStart, i, l, hh)) continue;
          for (int q = 0; q < t.ne; q++) {
            const Eff& e = t.e[q];
            for (int r = 0; r < e.times; r++) {
              if (e.kind == K_DMG) dmg[side] += (side ? fAtkNow : atkNow) * e.v / 100.0 * onSide[1 - side];
              else if (e.kind == K_HEAL) heal[side] += maxHp[side] * e.v / 100.0;
            }
          }
        }
      }
      dmg[1] *= foeX;
      hp[1] -= dmg[0]; hp[0] -= dmg[1]; if (hp[0] < minMe) minMe = hp[0];
      if (heal[0] > 0 && hp[0] > 0) { double g = mn(heal[0], maxHp[0] - hp[0]); if (g > 0) hp[0] += g; }
      if (heal[1] > 0 && hp[1] > 0) hp[1] = mn(maxHp[1], hp[1] + heal[1]);
    }
  }
  double hpMe = hp[0], foeHp = hp[1];
  double lost = foeD - foeHp, hpPct = baseD > 0 ? hpMe / baseD * 100.0 : 0.0, lostPct = foeD > 0 ? lost / foeD * 100.0 : 0.0;
  // rankOf：撐不住（或剩血低於門檻）[0, hp, lost]；扣血優先 [1, lost, hp]；打贏後保血 [2, round(剩血%×10), lost] 或沒打贏 [1, lost, hp]
  unsigned long long tier; double f1, f2;
  double lowPct = baseD > 0 ? minMe / baseD * 100.0 : 0.0;
  if (!(hpMe > 0 && hpPct >= P.minHp - 1e-9 && (!(P.minLow > 0) || lowPct >= P.minLow - 1e-9))) { tier = 0; f1 = P.minLow > 0 ? minMe : hpMe; f2 = lost; }
  else if (!P.prio) { tier = 1; f1 = lost; f2 = hpMe; }
  else if (lostPct >= 100.0 - 1e-9) { tier = 2; f1 = P.prio == 2 ? floor(lowPct * 10.0 + 0.5) * 100000.0 + floor(hpPct * 10.0 + 0.5) : floor(hpPct * 10.0 + 0.5); f2 = lost; }
  else { tier = 1; f1 = lost; f2 = hpMe; }
  if (out) { out[0] = (double)tier; out[1] = f1; out[2] = f2; out[3] = hpMe; out[4] = lost; out[5] = baseD; out[6] = foeD; }
  Key k; k.a = (tier << 60) | (ordD(f1) >> 4); k.b = ordD(f2);
  return k;
}

/* ---------------------------------------------------------------- 搜尋：很多條獨立的爬山鏈（隨機改一處，不比現在差就接受；卡住就重開） */
struct Rng { unsigned long long s; HD unsigned int next() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return (unsigned int)(s >> 11); } HD int below(int n) { return n > 0 ? (int)(next() % (unsigned)n) : 0; } };

// 同一張卡的特性有沒有同名（dup＝false 時不行）：指定的＋自由格挑的
HD bool dupOk(const Prob& P, const Slot& s) {
  if (P.dup) return true;
  int b[LOCK_T + FREE_T], n = 0; const Opt& o = P.opt[s.o];
  for (int k = 0; k < o.nl; k++) b[n++] = P.tr[o.lk[k]].base;
  for (int j = 0; j < o.free; j++) if (s.t[j] >= 0) { int x = P.tr[P.have[s.t[j]]].base; for (int q = 0; q < n; q++) if (b[q] == x) return false; b[n++] = x; }
  return true;
}
// 換成選項 o：自由格沿用（超過的、同名的清掉），範圍照新卡（flex 的夾在上限內）
HD void setOpt(const Prob& P, Slot& s, int o) {
  const Opt& op = P.opt[o]; s.o = (short)o;
  for (int j = 0; j < FREE_T; j++) if (j >= op.free) s.t[j] = -1;
  if (!P.dup) {
    int b[LOCK_T + FREE_T], n = 0;
    for (int k = 0; k < op.nl; k++) b[n++] = P.tr[op.lk[k]].base;
    for (int j = 0; j < op.free; j++) if (s.t[j] >= 0) { int x = P.tr[P.have[s.t[j]]].base; bool clash = false; for (int q = 0; q < n; q++) if (b[q] == x) clash = true; if (clash) s.t[j] = -1; else b[n++] = x; }
  }
  if (op.frl >= 0) { s.rl = (signed char)mn((int)s.rl < 0 ? op.frl : (int)s.rl, op.frl); s.rr = (signed char)mn((int)s.rr < 0 ? op.frr : (int)s.rr, op.frr); if (s.rl < 0) s.rl = 0; if (s.rr < 0) s.rr = 0; }
  else { s.rl = (signed char)op.rl; s.rr = (signed char)op.rr; }
}
HD bool keyUsed(const Prob& P, const Deck& D, int key, int except) { for (int i = 0; i < 5; i++) if (i != except && D.s[i].o >= 0 && P.opt[D.s[i].o].key == key) return true; return false; }
HD void randomTraits(const Prob& P, Slot& s, Rng& r) {
  const Opt& op = P.opt[s.o];
  for (int j = 0; j < FREE_T; j++) {
    s.t[j] = -1;
    if (j >= op.free || P.nHave == 0) continue;
    for (int tries = 0; tries < 6; tries++) { s.t[j] = (signed char)r.below(P.nHave); if (dupOk(P, s)) break; s.t[j] = -1; }
  }
  if (op.frl >= 0) { s.rl = (signed char)r.below(op.frl + 1); s.rr = (signed char)r.below(op.frr + 1); }
}
// 隨機的一組：filled 張不同配方的卡放在隨機的格子
HD void randomDeck(const Prob& P, Deck& D, Rng& r) {
  for (int i = 0; i < 5; i++) { D.s[i].o = -1; for (int j = 0; j < FREE_T; j++) D.s[i].t[j] = -1; D.s[i].rl = D.s[i].rr = 0; }
  int pos[5] = { 0, 1, 2, 3, 4 };
  for (int i = 4; i > 0; i--) { int j = r.below(i + 1); int t = pos[i]; pos[i] = pos[j]; pos[j] = t; }
  for (int k = 0; k < P.filled; k++) {
    int o = -1;
    for (int tries = 0; tries < 200; tries++) { int c = r.below(P.nOpt); if (!keyUsed(P, D, P.opt[c].key, -1)) { o = c; break; } }
    if (o < 0) for (int c = 0; c < P.nOpt; c++) if (!keyUsed(P, D, P.opt[c].key, -1)) { o = c; break; }
    if (o < 0) break;
    Slot& s = D.s[pos[k]]; s.rl = s.rr = -1; setOpt(P, s, o); randomTraits(P, s, r);
  }
}
// 一步：隨機改一處。回傳 false＝這次沒有可改的
HD bool mutate(const Prob& P, Deck& D, Rng& r) {
  int kind = r.below(100);
  if (kind < 45) { // 換一格的一個自由特性（或拿掉）
    for (int tries = 0; tries < 8; tries++) {
      int i = r.below(5); if (D.s[i].o < 0) continue; const Opt& op = P.opt[D.s[i].o]; if (op.free == 0 || P.nHave == 0) continue;
      int j = r.below(op.free); signed char old = D.s[i].t[j];
      D.s[i].t[j] = (signed char)(r.below(P.nHave + 1) - 1);
      if (D.s[i].t[j] == old || !dupOk(P, D.s[i])) { D.s[i].t[j] = old; continue; }
      return true;
    }
  } else if (kind < 55) { // 改 flex 卡的左或右範圍
    for (int tries = 0; tries < 8; tries++) {
      int i = r.below(5); if (D.s[i].o < 0) continue; const Opt& op = P.opt[D.s[i].o]; if (op.frl < 0) continue;
      if (r.below(2)) { if (op.frl == 0) continue; D.s[i].rl = (signed char)r.below(op.frl + 1); } else { if (op.frr == 0) continue; D.s[i].rr = (signed char)r.below(op.frr + 1); }
      return true;
    }
  } else if (kind < 70) { // 兩格對調（含空格）
    int a = r.below(5), b = r.below(4); if (b >= a) b++;
    if (D.s[a].o < 0 && D.s[b].o < 0) return false;
    Slot t = D.s[a]; D.s[a] = D.s[b]; D.s[b] = t; return true;
  } else if (kind < 92) { // 換一張卡（或同一張換顏色）
    for (int tries = 0; tries < 8; tries++) {
      int i = r.below(5); if (D.s[i].o < 0) continue;
      int c = r.below(P.nOpt); if (c == D.s[i].o || keyUsed(P, D, P.opt[c].key, i)) continue;
      setOpt(P, D.s[i], c); if (r.below(3) == 0) randomTraits(P, D.s[i], r);
      return true;
    }
  } else { // 一格的特性和範圍全部重抽
    for (int tries = 0; tries < 8; tries++) { int i = r.below(5); if (D.s[i].o < 0) continue; randomTraits(P, D.s[i], r); return true; }
  }
  return false;
}
// 照「攻＋防」挑前幾強的（和 JS 的第一個起點一樣），位置照順序
HD void greedyDeck(const Prob& P, Deck& D, const int* order, Rng& r) {
  for (int i = 0; i < 5; i++) { D.s[i].o = -1; for (int j = 0; j < FREE_T; j++) D.s[i].t[j] = -1; D.s[i].rl = D.s[i].rr = 0; }
  int k = 0;
  for (int q = 0; q < P.nOpt && k < P.filled; q++) { int o = order[q]; if (keyUsed(P, D, P.opt[o].key, -1)) continue; Slot& s = D.s[k++]; s.rl = s.rr = -1; setOpt(P, s, o); randomTraits(P, s, r); }
}

struct Chain { Deck cur, best; Key ck, bk; Rng rng; int stall; };
#define STALL 3000

HD void chainInit(const Prob& P, Chain& c, unsigned long long seed, int id, const int* order) {
  c.rng.s = seed ^ (0x9E3779B97F4A7C15ull * (unsigned long long)(id + 1)); if (!c.rng.s) c.rng.s = 1;
  for (int i = 0; i < 4; i++) c.rng.next();
  if (id % 16 == 0) greedyDeck(P, c.cur, order, c.rng); else randomDeck(P, c.cur, c.rng);
  c.ck = evalDeck(P, c.cur); c.best = c.cur; c.bk = c.ck; c.stall = 0;
}
// 跑 n 步；回傳評估次數。restart：卡住時在這裡重開（GPU）；否則卡住就提早回來（CPU 換下一條鏈）
HD int chainRun(const Prob& P, Chain& c, int n, Deck* bestOut, Key* bestKeyOut, bool restart) {
  int evals = 0;
  for (int it = 0; it < n; it++) {
    if (c.stall > STALL) { if (!restart) break; randomDeck(P, c.cur, c.rng); c.ck = evalDeck(P, c.cur); evals++; c.stall = 0; }
    Deck nb = c.cur;
    if (!mutate(P, nb, c.rng)) { c.stall++; continue; }
    Key k = evalDeck(P, nb); evals++;
    if (keyGe(k, c.ck)) { c.cur = nb; if (keyGt(k, c.ck)) c.stall = 0; else c.stall++; c.ck = k; } else c.stall++;
    if (keyGt(c.ck, c.bk)) { c.bk = c.ck; c.best = c.cur; }
    if (keyGt(c.ck, *bestKeyOut)) { *bestKeyOut = c.ck; *bestOut = c.cur; }
  }
  return evals;
}

__global__ void kRun(const Prob* P, Chain* chains, int nChains, int steps, Deck* bests, Key* bestKeys, unsigned long long* evals) {
  int id = blockIdx.x * blockDim.x + threadIdx.x; if (id >= nChains) return;
  Chain c = chains[id]; Deck b = bests[id]; Key bk = bestKeys[id];
  int e = chainRun(*P, c, steps, &b, &bk, true);
  chains[id] = c; bests[id] = b; bestKeys[id] = bk;
  atomicAdd(evals, (unsigned long long)e);
}
__global__ void kInit(const Prob* P, Chain* chains, int nChains, unsigned long long seed, const int* order, Deck* bests, Key* bestKeys) {
  int id = blockIdx.x * blockDim.x + threadIdx.x; if (id >= nChains) return;
  Chain c; chainInit(*P, c, seed, id, order); chains[id] = c; bests[id] = c.best; bestKeys[id] = c.bk;
}

/* ---------------------------------------------------------------- 讀輸入、輸出 */
static bool readProb(const char* path, Prob& P) {
  FILE* f = fopen(path, "r"); if (!f) return false;
  char head[16]; int ver;
  if (fscanf(f, "%15s %d", head, &ver) != 2 || strcmp(head, "DECK") != 0 || ver != 3) { fclose(f); return false; }
  if (fscanf(f, "%lf %lf %lf %lf %d %lf %d %d %d %lf %lf", &P.level, &P.pct, &P.near, &P.brk, &P.mul, &P.minHp, &P.prio, &P.dup, &P.filled, &P.foeExtra, &P.minLow) != 11) { fclose(f); return false; }
  if (fscanf(f, "%d", &P.nTr) != 1 || P.nTr < 0 || P.nTr > MAXTR) { fclose(f); return false; }
  for (int i = 0; i < P.nTr; i++) {
    Trait& t = P.tr[i];
    if (fscanf(f, "%d %d %d", &t.trig, &t.base, &t.ne) != 3 || t.trig < T_PS || t.trig > T_OUTR || t.ne < 0 || t.ne > MAXEFF) { fclose(f); return false; }
    for (int q = 0; q < t.ne; q++) if (fscanf(f, "%d %d %lf %d %d", &t.e[q].kind, &t.e[q].target, &t.e[q].v, &t.e[q].times, &t.e[q].color) != 5 || t.e[q].kind < 0 || t.e[q].kind > K_ZERO || t.e[q].target < 0 || t.e[q].target > 1 || t.e[q].times < 1 || t.e[q].times > 100) { fclose(f); return false; }
  }
  if (fscanf(f, "%d", &P.nHave) != 1 || P.nHave < 0 || P.nHave > MAXHAVE) { fclose(f); return false; }
  for (int i = 0; i < P.nHave; i++) if (fscanf(f, "%d", &P.have[i]) != 1 || P.have[i] < 0 || P.have[i] >= P.nTr) { fclose(f); return false; }
  for (int i = 0; i < 5; i++) {
    OppC& o = P.opp[i];
    if (fscanf(f, "%d %lf %lf %d %d %d", &o.color, &o.atk, &o.def, &o.rl, &o.rr, &o.nt) != 6 || o.nt < 0 || o.nt > OPP_T) { fclose(f); return false; }
    for (int k = 0; k < o.nt; k++) if (fscanf(f, "%d", &o.t[k]) != 1 || o.t[k] < 0 || o.t[k] >= P.nTr) { fclose(f); return false; }
  }
  if (fscanf(f, "%d", &P.nOpt) != 1 || P.nOpt < 1 || P.nOpt > MAXOPT) { fclose(f); return false; }
  int maxKey = 0;
  for (int i = 0; i < P.nOpt; i++) {
    Opt& o = P.opt[i];
    if (fscanf(f, "%d %d %lf %lf %d %d %d %d %d %d", &o.key, &o.color, &o.atk, &o.def, &o.free, &o.rl, &o.rr, &o.frl, &o.frr, &o.nl) != 10 || o.nl < 0 || o.nl > LOCK_T || o.free < 0 || o.free > FREE_T) { fclose(f); return false; }
    for (int k = 0; k < o.nl; k++) if (fscanf(f, "%d", &o.lk[k]) != 1 || o.lk[k] < 0 || o.lk[k] >= P.nTr) { fclose(f); return false; }
    maxKey = mx(maxKey, o.key + 1);
  }
  P.nKeys = maxKey; P.filled = mn(P.filled, mn(5, P.nKeys));
  fclose(f); return true;
}
static std::mutex outMu;
static void say(const char* fmt, ...) {
  std::lock_guard<std::mutex> g(outMu);
  va_list ap; va_start(ap, fmt); vprintf(fmt, ap); va_end(ap); fflush(stdout);
}
static bool sameDeck(const Deck& a, const Deck& b) { return memcmp(&a, &b, sizeof(Deck)) == 0; }
static void printDeck(const Prob& P, const Deck& D, const Key& k) {
  char buf[512]; int n = snprintf(buf, sizeof(buf), "D %llu %llu %llu |", k.a >> 60, k.a & 0x0FFFFFFFFFFFFFFFull, k.b);
  for (int i = 0; i < 5; i++) {
    const Slot& s = D.s[i];
    n += snprintf(buf + n, sizeof(buf) - n, "%s%d,%d,%d,%d,%d,%d", i ? ";" : " ", (int)s.o, (int)s.t[0], (int)s.t[1], (int)s.t[2], (int)s.rl, (int)s.rr);
  }
  say("%s\n", buf);
  (void)P;
}
// 最好的幾組（去掉重複的）
static void emitTop(const Prob& P, std::vector<std::pair<Key, Deck>>& all, int topK) {
  std::sort(all.begin(), all.end(), [](const std::pair<Key, Deck>& x, const std::pair<Key, Deck>& y) { return keyGt(x.first, y.first); });
  std::vector<Deck> out;
  for (auto& e : all) {
    if ((int)out.size() >= topK) break;
    bool dup = false; for (auto& d : out) if (sameDeck(d, e.second)) { dup = true; break; }
    if (dup) continue;
    out.push_back(e.second); printDeck(P, e.second, e.first);
  }
}

#define CK(x) do { cudaError_t e_ = (x); if (e_ != cudaSuccess) { ok = false; goto gpu_fail; } } while (0)

__global__ void kEval(const Prob* P, const Deck* decks, int n, double* out) {
  int i = blockIdx.x * blockDim.x + threadIdx.x; if (i >= n) return;
  evalDeck(*P, decks[i], out + i * 7);
}
static bool parseDeck(const char* line, Deck& D) {
  for (int i = 0; i < 5; i++) {
    int o, a, b, c, l, r; int n = 0;
    if (sscanf(line, "%d,%d,%d,%d,%d,%d%n", &o, &a, &b, &c, &l, &r, &n) != 6) return false;
    D.s[i].o = (short)o; D.s[i].t[0] = (signed char)a; D.s[i].t[1] = (signed char)b; D.s[i].t[2] = (signed char)c; D.s[i].rl = (signed char)l; D.s[i].rr = (signed char)r;
    line += n; while (*line == ';' || *line == ' ') line++;
  }
  return true;
}
// InFalsusDeck <輸入檔> eval <編組檔>：每行「選項,特性,特性,特性,左,右;…」→ 每行印「C 級別 主要 次要 剩血 扣血 總防 對手總防」（CPU）和「G …」（GPU，有的話）
static int evalMode(const Prob& P, const char* decksFile) {
  FILE* f = fopen(decksFile, "r"); if (!f) return 4;
  std::vector<Deck> ds; char buf[1024];
  while (fgets(buf, sizeof(buf), f)) { Deck D; if (parseDeck(buf, D)) ds.push_back(D); }
  fclose(f);
  for (auto& D : ds) { double o[7]; evalDeck(P, D, o); printf("C %.0f %.17g %.17g %.17g %.17g %.17g %.17g\n", o[0], o[1], o[2], o[3], o[4], o[5], o[6]); }
  int dev = 0;
  if (cudaGetDeviceCount(&dev) == cudaSuccess && dev > 0 && !ds.empty()) {
    Prob* dP; Deck* dD; double* dO; int n = (int)ds.size(); std::vector<double> h(n * 7);
    if (cudaMalloc(&dP, sizeof(Prob)) == cudaSuccess && cudaMalloc(&dD, sizeof(Deck) * n) == cudaSuccess && cudaMalloc(&dO, sizeof(double) * 7 * n) == cudaSuccess) {
      cudaMemcpy(dP, &P, sizeof(Prob), cudaMemcpyHostToDevice); cudaMemcpy(dD, ds.data(), sizeof(Deck) * n, cudaMemcpyHostToDevice);
      kEval<<<(n + 127) / 128, 128>>>(dP, dD, n, dO);
      if (cudaDeviceSynchronize() == cudaSuccess && cudaMemcpy(h.data(), dO, sizeof(double) * 7 * n, cudaMemcpyDeviceToHost) == cudaSuccess)
        for (int i = 0; i < n; i++) printf("G %.0f %.17g %.17g %.17g %.17g %.17g %.17g\n", h[i * 7], h[i * 7 + 1], h[i * 7 + 2], h[i * 7 + 3], h[i * 7 + 4], h[i * 7 + 5], h[i * 7 + 6]);
      cudaFree(dP); cudaFree(dD); cudaFree(dO);
    }
  }
  fflush(stdout);
  return 0;
}

int main(int argc, char** argv) {
  if (argc == 4 && std::string(argv[2]) == "eval") { static Prob P0; memset(&P0, 0, sizeof(P0)); if (!readProb(argv[1], P0)) { fprintf(stderr, "輸入格式不對\n"); return 3; } return evalMode(P0, argv[3]); }
  if (argc < 6) { fprintf(stderr, "用法：InFalsusDeck <輸入檔> <毫秒> <auto|gpu|cpu> <執行緒數> <種子> [回傳幾組]\n"); return 2; }
  static Prob P; memset(&P, 0, sizeof(P));
  if (!readProb(argv[1], P)) { fprintf(stderr, "輸入格式不對\n"); return 3; }
  double limitMs = atof(argv[2]); std::string mode = argv[3]; int threads = mx(1, atoi(argv[4])); unsigned long long seed = strtoull(argv[5], 0, 10); int topK = argc > 6 ? mx(1, atoi(argv[6])) : 24;
  auto t0 = std::chrono::steady_clock::now();
  auto ms = [&]() { return std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count(); };
  std::vector<int> order(P.nOpt); for (int i = 0; i < P.nOpt; i++) order[i] = i;
  std::stable_sort(order.begin(), order.end(), [&](int a, int b) { return P.opt[a].atk + P.opt[a].def > P.opt[b].atk + P.opt[b].def; });
  std::vector<std::pair<Key, Deck>> results;
  unsigned long long totalEvals = 0;
  bool ok = true;

  int devCount = 0;
  bool useGpu = mode != "cpu" && cudaGetDeviceCount(&devCount) == cudaSuccess && devCount > 0;
  if (useGpu) {
    cudaDeviceProp pr; cudaGetDeviceProperties(&pr, 0);
    Prob* dP = nullptr; Chain* dC = nullptr; Deck* dB = nullptr; Key* dK = nullptr; int* dO = nullptr; unsigned long long* dE = nullptr;
    int nChains = pr.multiProcessorCount * 4 * 128, block = 128, steps = 32;
    say("E gpu %s\n", pr.name);
    CK(cudaMalloc(&dP, sizeof(Prob))); CK(cudaMemcpy(dP, &P, sizeof(Prob), cudaMemcpyHostToDevice));
    CK(cudaMalloc(&dC, sizeof(Chain) * nChains)); CK(cudaMalloc(&dB, sizeof(Deck) * nChains)); CK(cudaMalloc(&dK, sizeof(Key) * nChains));
    CK(cudaMalloc(&dO, sizeof(int) * P.nOpt)); CK(cudaMemcpy(dO, order.data(), sizeof(int) * P.nOpt, cudaMemcpyHostToDevice));
    CK(cudaMalloc(&dE, 8)); CK(cudaMemset(dE, 0, 8));
    kInit<<<(nChains + block - 1) / block, block>>>(dP, dC, nChains, seed, dO, dB, dK); CK(cudaGetLastError()); CK(cudaDeviceSynchronize());
    {
      double lastP = 0;
      while (ms() < limitMs) {
        auto a = std::chrono::steady_clock::now();
        kRun<<<(nChains + block - 1) / block, block>>>(dP, dC, nChains, steps, dB, dK, dE); CK(cudaGetLastError()); CK(cudaDeviceSynchronize());
        double took = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - a).count();
        // 每次啟動控制在 30～80 毫秒（Windows 的顯示驅動會砍掉跑太久的 GPU 工作）
        if (took < 30 && steps < 4096) steps *= 2; else if (took > 80 && steps > 4) steps /= 2;
        if (ms() - lastP > 1000) { lastP = ms(); unsigned long long e = 0; cudaMemcpy(&e, dE, 8, cudaMemcpyDeviceToHost); say("P %.0f %llu\n", ms(), e); }
      }
    }
    {
      std::vector<Deck> hb(nChains); std::vector<Key> hk(nChains);
      CK(cudaMemcpy(hb.data(), dB, sizeof(Deck) * nChains, cudaMemcpyDeviceToHost)); CK(cudaMemcpy(hk.data(), dK, sizeof(Key) * nChains, cudaMemcpyDeviceToHost));
      CK(cudaMemcpy(&totalEvals, dE, 8, cudaMemcpyDeviceToHost));
      for (int i = 0; i < nChains; i++) results.push_back({ hk[i], hb[i] });
    }
  gpu_fail:
    cudaFree(dP); cudaFree(dC); cudaFree(dB); cudaFree(dK); cudaFree(dO); cudaFree(dE);
    if (!ok) { results.clear(); useGpu = false; say("W GPU 失敗，改用 CPU\n"); }
  }
  if (!useGpu) {
    say("E cpu %d\n", threads);
    std::vector<std::thread> ts; std::vector<unsigned long long> ev(threads, 0); std::mutex rm;
    for (int t = 0; t < threads; t++) ts.emplace_back([&, t] {
      std::vector<std::pair<Key, Deck>> mine;
      for (int chainId = t; ms() < limitMs; chainId += threads) {
        Chain c; chainInit(P, c, seed, chainId, order.data()); Deck b = c.best; Key bk = c.bk;
        while (ms() < limitMs && c.stall <= STALL) ev[t] += chainRun(P, c, 256, &b, &bk, false); // 卡住了就留下這條鏈的最好、換一條
        mine.push_back({ bk, b });
        if (mine.size() > 64) { std::sort(mine.begin(), mine.end(), [](const std::pair<Key, Deck>& x, const std::pair<Key, Deck>& y) { return keyGt(x.first, y.first); }); mine.resize(32); }
      }
      std::lock_guard<std::mutex> g(rm); for (auto& e : mine) results.push_back(e);
    });
    for (auto& t : ts) t.join();
    for (auto e : ev) totalEvals += e;
  }
  emitTop(P, results, topK);
  say("Z %llu %.0f\n", totalEvals, ms());
  return 0;
}
