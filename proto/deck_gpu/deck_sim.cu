// GPU 原型：src/deck.js 的 simulate 照搬成 C++（__host__ __device__ 同一份），
// 量「每秒能模擬幾組編組」：GPU（CUDA）vs CPU 多執行緒（同一份程式碼、MSVC /O2、std::thread）。
//
//   deck_sim verify <decks.txt>                      逐組和 JS 的答案比對（double 與 float，CPU 與 GPU）
//   deck_sim bench <decks.txt> gpu|cpu <threads> <n> double|float
//        隨機搜尋：從 4096 張候選（卡＋特性）裡每次隨機挑 5 張對同一個對手模擬、留最好的，量吞吐量
//
// 編譯（要 CUDA Toolkit ＋ MSVC）：proto/deck_gpu/build.cmd
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <cmath>
#include <vector>
#include <thread>
#include <chrono>
#include <algorithm>
#include <string>
#include <cuda_runtime.h>

#define HD __host__ __device__ __forceinline__
#define MAXT 4

enum { T_PS, T_PE, T_PSE, T_IN, T_OUT, T_RENTER, T_REXIT, T_RPS, T_RPE, T_INR, T_OUTR };
enum { E_DMG, E_HEAL, E_FAD, E_FD, E_FA, E_AD, E_A, E_D, E_CRIT, E_ZERO };

template <typename R> struct TrT { int trig, eff; R v; int color; };
template <typename R> struct CardT { int present, color; R atk, def; int rl, rr, nT; TrT<R> t[MAXT]; };
template <typename R> struct OptsT { R level, colorPct, near, brk; int mul; };
template <typename R> struct ResT { R dealt, taken, healed, hp, lost, baseA, baseD, foeD; };

template <typename T> HD T min(T a, T b) { return b < a ? b : a; }
template <typename T> HD T max(T a, T b) { return a < b ? b : a; }
HD int popc5(int m) { return (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1) + ((m >> 3) & 1) + ((m >> 4) & 1); }
HD bool isColor(int c) { return c >= 0 && c < 5; }
HD int beats(int c) { return c == 0 ? 2 : c == 1 ? 3 : c == 2 ? 4 : c == 3 ? 0 : 1; } // 紅→綠→紫→黃→藍→紅
HD bool advantage(int a, int b) { return isColor(a) && isColor(b) && beats(a) == b; }
HD bool isDuring(int tr) { return tr == T_IN || tr == T_OUT || tr == T_INR || tr == T_OUTR; }
HD bool activeDuring(int tr, int p, int i, int lo, int hi) {
  if (tr == T_IN) return p == i;
  if (tr == T_OUT) return p != i;
  if (tr == T_INR) return p >= lo && p <= hi;
  if (tr == T_OUTR) return p < lo || p > hi;
  return false;
}
HD bool firesAt(int tr, int p, bool atStart, int i, int lo, int hi) {
  if (atStart) return (tr == T_PS && p == i) || (tr == T_PSE && p == i) || (tr == T_RENTER && p == lo) || (tr == T_RPS && p >= lo && p <= hi);
  return (tr == T_PE && p == i) || (tr == T_PSE && p == i) || (tr == T_REXIT && p == hi) || (tr == T_RPE && p >= lo && p <= hi);
}
template <typename R> HD R join(R acc, R v, int mul) { return mul ? acc * (R(1) + v / R(100)) : acc + v / R(100); }

// my[i] ＝ nullptr 表示空格；op 一定有 5 張（沒填數值的算 100／100）
template <typename R>
HD void simulate(const CardT<R>* const my[5], const CardT<R>* op, const OptsT<R>& o, ResT<R>& res) {
  const R EMPTY = R(100), ADV = R(1.25);
  int kinds = 0;
  R myAdv[5], foeAdv[5];
  for (int i = 0; i < 5; i++) {
    int mc = my[i] ? my[i]->color : -1, fc = op[i].color;
    if (my[i] && isColor(mc)) kinds |= 1 << mc;
    myAdv[i] = my[i] && advantage(mc, fc) ? ADV : R(1);
    foeAdv[i] = my[i] && advantage(fc, mc) ? ADV : R(1);
  }
  int nk = popc5(kinds);
  R K = (R(1) + o.colorPct * R(nk) / R(100)) * (R(1) + o.level * R(0.01));
  R myCard[5], foeCard[5], baseA = 0, baseD = 0, foeA = 0, foeD = 0;
  int lo[5], hi[5], flo[5], fhi[5];
  for (int i = 0; i < 5; i++) {
    R a = (my[i] ? my[i]->atk : EMPTY) * myAdv[i], d = (my[i] ? my[i]->def : EMPTY) * myAdv[i];
    baseA += a; baseD += d; myCard[i] = a * K;
    bool has = op[i].atk > 0 || op[i].def > 0;
    R fa = (has ? op[i].atk : EMPTY) * foeAdv[i];
    foeA += fa; foeD += (has ? op[i].def : EMPTY) * foeAdv[i]; foeCard[i] = fa;
    lo[i] = my[i] ? max(0, i - my[i]->rl) : 0; hi[i] = my[i] ? min(4, i + my[i]->rr) : 0;
    flo[i] = max(0, i - op[i].rl); fhi[i] = min(4, i + op[i].rr);
  }
  baseA *= K; baseD *= K;
  R brk = min(R(1), o.brk / R(100)), near = min(R(1) - brk, o.near / R(100)), exact = R(1) - brk - near;
  R hp = baseD, foeHp = foeD, dealt = 0, taken = 0, healed = 0;
  const int mul = o.mul;
  for (int p = 0; p < 5; p++) {
    R mAtkUp = 1, mDefUp = 1, mAtkDn = 1, mDefDn = 1, fAtkUp = 1, fDefUp = 1, fAtkDn = 1, fDefDn = 1, foeCrit = 1;
    bool myZero = false, foeZero = false;
    for (int i = 0; i < 5; i++) {
      if (my[i]) for (int k = 0; k < my[i]->nT; k++) {
        const TrT<R>& t = my[i]->t[k];
        if (!isDuring(t.trig) || !activeDuring(t.trig, p, i, lo[i], hi[i])) continue;
        int e = t.eff; R v = t.v;
        if (e == E_A || e == E_AD) mAtkUp = join(mAtkUp, v, mul);
        if (e == E_D || e == E_AD) mDefUp = join(mDefUp, v, mul);
        if (e == E_FA || e == E_FAD) fAtkDn = join(fAtkDn, v, mul);
        if (e == E_FD || e == E_FAD) fDefDn = join(fDefDn, v, mul);
        if (e == E_ZERO && op[p].color != t.color) foeZero = true;
      }
      for (int k = 0; k < op[i].nT; k++) {
        const TrT<R>& t = op[i].t[k];
        if (!isDuring(t.trig) || !activeDuring(t.trig, p, i, flo[i], fhi[i])) continue;
        int e = t.eff; R v = t.v;
        if (e == E_A || e == E_AD) fAtkUp = join(fAtkUp, v, mul);
        if (e == E_D || e == E_AD) fDefUp = join(fDefUp, v, mul);
        if (e == E_FA || e == E_FAD) mAtkDn = join(mAtkDn, v, mul);
        if (e == E_FD || e == E_FAD) mDefDn = join(mDefDn, v, mul);
        if (e == E_CRIT) foeCrit = join(foeCrit, v, mul);
        if (e == E_ZERO && !(my[p] && my[p]->color == t.color)) myZero = true;
      }
    }
    R myAtkMod = myZero ? R(0) : mAtkUp / mAtkDn, foeAtkMod = foeZero ? R(0) : fAtkUp / fAtkDn;
    R atkNow = baseA * myAtkMod, fAtkNow = foeA * foeAtkMod;
    R onFoe = fDefDn / fDefUp, onMe = mDefDn / mDefUp;
    for (int s = 0; s < 3; s += 2) { // s＝0：階段開始的爆發；中間是音符傷害；s＝2：階段結束的爆發
      bool atStart = s == 0;
      if (s == 2) {
        R nd = atkNow * onFoe / R(5) * (exact + R(0.5) * near);
        R nt = fAtkNow * onMe / R(5) * (exact + near + R(5) * brk * foeCrit);
        dealt += nd; foeHp -= nd; taken += nt; hp -= nt;
      }
      R out = 0, inn = 0, myHeal = 0, theirHeal = 0;
      for (int i = 0; i < 5; i++) {
        if (my[i]) for (int k = 0; k < my[i]->nT; k++) {
          const TrT<R>& t = my[i]->t[k];
          if (isDuring(t.trig) || !firesAt(t.trig, p, atStart, i, lo[i], hi[i])) continue;
          if (t.eff == E_DMG) out += myCard[i] * myAtkMod * t.v / R(100) * onFoe;
          else if (t.eff == E_HEAL) myHeal += baseD * t.v / R(100);
        }
        for (int k = 0; k < op[i].nT; k++) {
          const TrT<R>& t = op[i].t[k];
          if (isDuring(t.trig) || !firesAt(t.trig, p, atStart, i, flo[i], fhi[i])) continue;
          if (t.eff == E_DMG) inn += foeCard[i] * foeAtkMod * t.v / R(100) * onMe;
          else if (t.eff == E_HEAL) theirHeal += foeD * t.v / R(100);
        }
      }
      dealt += out; foeHp -= out; taken += inn; hp -= inn;
      if (myHeal > 0 && hp > 0) { R g = min(myHeal, baseD - hp); if (g > 0) { hp += g; healed += g; } }
      if (theirHeal > 0 && foeHp > 0) foeHp = min(foeD, foeHp + theirHeal);
    }
  }
  res.dealt = dealt; res.taken = taken; res.healed = healed; res.hp = hp; res.lost = foeD - foeHp;
  res.baseA = baseA; res.baseD = baseD; res.foeD = foeD;
}

// 名次編碼成一個 64 位元整數（大的好）：級別（0 撐不住、1 沒打贏、2 打贏）｜打贏時剩血 %×10｜扣血
template <typename R> HD unsigned long long rankKey(const ResT<R>& r) {
  R lp = r.foeD > 0 ? r.lost / r.foeD * R(100) : R(0);
  unsigned long long tier = !(r.hp > 0) ? 0 : (lp >= R(100) - R(1e-9) ? 2 : 1); // 同 deck.js rankOf（minHp＝0）
  R hpPct = r.baseD > 0 ? r.hp / r.baseD * R(100) : R(0);
  unsigned long long h = tier == 2 ? (unsigned long long)(hpPct * R(10) + R(0.5)) : 0ull;
  R l = r.lost < 0 ? R(0) : r.lost;
  unsigned long long lv = (unsigned long long)min(l, R(1.7e13));
  return (tier << 58) | (min(h, 1023ull) << 48) | (lv & 0xFFFFFFFFFFFFull);
}

HD unsigned long long mix64(unsigned long long x) {
  x += 0x9E3779B97F4A7C15ull; x = (x ^ (x >> 30)) * 0xBF58476D1CE4E5B9ull; x = (x ^ (x >> 27)) * 0x94D049BB133111EBull; return x ^ (x >> 31);
}
// 第 j 次嘗試：隨機挑 5 張（12 位元一張，候選 4096 張）
template <typename R> HD unsigned long long tryOne(const CardT<R>* pool, const CardT<R>* opp, const OptsT<R>& o, unsigned long long seed, unsigned long long j) {
  unsigned long long h = mix64(seed ^ (j * 0xD1B54A32D192ED03ull));
  const CardT<R>* my[5];
  for (int i = 0; i < 5; i++) my[i] = &pool[(h >> (12 * i)) & 4095];
  ResT<R> r; simulate<R>(my, opp, o, r);
  return rankKey(r);
}

template <typename R>
__global__ void kRandom(const CardT<R>* pool, const CardT<R>* opp, OptsT<R> o, unsigned long long n, unsigned long long seed, unsigned long long* best) {
  unsigned long long b = 0;
  for (unsigned long long j = blockIdx.x * (unsigned long long)blockDim.x + threadIdx.x; j < n; j += (unsigned long long)gridDim.x * blockDim.x) {
    unsigned long long k = tryOne<R>(pool, opp, o, seed, j); if (k > b) b = k;
  }
  for (int off = 16; off > 0; off >>= 1) { unsigned long long x = __shfl_down_sync(0xffffffffu, b, off); if (x > b) b = x; }
  if ((threadIdx.x & 31) == 0) atomicMax(best, b);
}
template <typename R>
__global__ void kVerify(const CardT<R>* my, const int* present, const CardT<R>* opp, const OptsT<R>* o, int n, ResT<R>* out) {
  int k = blockIdx.x * blockDim.x + threadIdx.x; if (k >= n) return;
  const CardT<R>* m[5]; for (int i = 0; i < 5; i++) m[i] = present[k * 5 + i] ? &my[k * 5 + i] : nullptr;
  simulate<R>(m, opp + k * 5, o[k], out[k]);
}

/* ------------------------------------------------------------------ 讀檔 */
struct Deck { OptsT<double> o; CardT<double> opp[5], my[5]; int present[5]; double exp[8]; };
static std::vector<Deck> readDecks(const char* path) {
  FILE* f = fopen(path, "r"); if (!f) { fprintf(stderr, "開不了 %s\n", path); exit(2); }
  int n; if (fscanf(f, "%d", &n) != 1) exit(2);
  std::vector<Deck> v(n);
  auto rdT = [&](CardT<double>& c) {
    if (fscanf(f, "%d", &c.nT) != 1) exit(3);
    if (c.nT > MAXT) { fprintf(stderr, "特性超過 %d 個\n", MAXT); exit(3); }
    for (int k = 0; k < c.nT; k++) if (fscanf(f, "%d %d %lf %d", &c.t[k].trig, &c.t[k].eff, &c.t[k].v, &c.t[k].color) != 4) exit(3);
  };
  for (auto& d : v) {
    if (fscanf(f, "%lf %lf %lf %lf %d", &d.o.level, &d.o.colorPct, &d.o.near, &d.o.brk, &d.o.mul) != 5) exit(3);
    for (int i = 0; i < 5; i++) { auto& c = d.opp[i]; c.present = 1; if (fscanf(f, "%d %lf %lf %d %d", &c.color, &c.atk, &c.def, &c.rl, &c.rr) != 5) exit(3); rdT(c); }
    for (int i = 0; i < 5; i++) {
      auto& c = d.my[i]; if (fscanf(f, "%d", &d.present[i]) != 1) exit(3); c = CardT<double>(); c.present = d.present[i];
      if (!d.present[i]) continue;
      if (fscanf(f, "%d %lf %lf %d %d", &c.color, &c.atk, &c.def, &c.rl, &c.rr) != 5) exit(3); rdT(c);
    }
    for (int k = 0; k < 8; k++) if (fscanf(f, "%lf", &d.exp[k]) != 1) exit(3);
  }
  fclose(f); return v;
}
template <typename R> CardT<R> conv(const CardT<double>& c) {
  CardT<R> x; x.present = c.present; x.color = c.color; x.atk = R(c.atk); x.def = R(c.def); x.rl = c.rl; x.rr = c.rr; x.nT = c.nT;
  for (int k = 0; k < MAXT; k++) { x.t[k].trig = c.t[k].trig; x.t[k].eff = c.t[k].eff; x.t[k].v = R(c.t[k].v); x.t[k].color = c.t[k].color; }
  return x;
}
template <typename R> OptsT<R> convO(const OptsT<double>& o) { OptsT<R> x; x.level = R(o.level); x.colorPct = R(o.colorPct); x.near = R(o.near); x.brk = R(o.brk); x.mul = o.mul; return x; }
#define CK(x) do { cudaError_t e_ = (x); if (e_ != cudaSuccess) { fprintf(stderr, "CUDA: %s (%s:%d)\n", cudaGetErrorString(e_), __FILE__, __LINE__); exit(4); } } while (0)

template <typename R> double relErr(const ResT<R>& r, const double* e) {
  double got[8] = { (double)r.dealt, (double)r.taken, (double)r.healed, (double)r.hp, (double)r.lost, (double)r.baseA, (double)r.baseD, (double)r.foeD }, w = 0;
  for (int k = 0; k < 8; k++) w = std::max(w, std::fabs(got[k] - e[k]) / std::max(1.0, std::fabs(e[k])));
  return w;
}
template <typename R> void verify(const std::vector<Deck>& v, const char* name) {
  int n = (int)v.size(); double worstC = 0, worstG = 0; int badRankC = 0, badRankG = 0;
  std::vector<CardT<R>> my(n * 5), opp(n * 5); std::vector<int> pres(n * 5); std::vector<OptsT<R>> o(n);
  for (int k = 0; k < n; k++) { for (int i = 0; i < 5; i++) { my[k * 5 + i] = conv<R>(v[k].my[i]); opp[k * 5 + i] = conv<R>(v[k].opp[i]); pres[k * 5 + i] = v[k].present[i]; } o[k] = convO<R>(v[k].o); }
  std::vector<ResT<R>> cpu(n), gpu(n);
  for (int k = 0; k < n; k++) { const CardT<R>* m[5]; for (int i = 0; i < 5; i++) m[i] = pres[k * 5 + i] ? &my[k * 5 + i] : nullptr; simulate<R>(m, &opp[k * 5], o[k], cpu[k]); }
  CardT<R>*dm, *dop; int* dp; OptsT<R>* dO; ResT<R>* dr;
  CK(cudaMalloc(&dm, sizeof(CardT<R>) * n * 5)); CK(cudaMalloc(&dop, sizeof(CardT<R>) * n * 5)); CK(cudaMalloc(&dp, sizeof(int) * n * 5)); CK(cudaMalloc(&dO, sizeof(OptsT<R>) * n)); CK(cudaMalloc(&dr, sizeof(ResT<R>) * n));
  CK(cudaMemcpy(dm, my.data(), sizeof(CardT<R>) * n * 5, cudaMemcpyHostToDevice)); CK(cudaMemcpy(dop, opp.data(), sizeof(CardT<R>) * n * 5, cudaMemcpyHostToDevice));
  CK(cudaMemcpy(dp, pres.data(), sizeof(int) * n * 5, cudaMemcpyHostToDevice)); CK(cudaMemcpy(dO, o.data(), sizeof(OptsT<R>) * n, cudaMemcpyHostToDevice));
  kVerify<R><<<(n + 127) / 128, 128>>>(dm, dp, dop, dO, n, dr); CK(cudaGetLastError()); CK(cudaDeviceSynchronize());
  CK(cudaMemcpy(gpu.data(), dr, sizeof(ResT<R>) * n, cudaMemcpyDeviceToHost));
  for (int k = 0; k < n; k++) {
    worstC = std::max(worstC, relErr(cpu[k], v[k].exp)); worstG = std::max(worstG, relErr(gpu[k], v[k].exp));
    ResT<double> e; e.dealt = v[k].exp[0]; e.taken = v[k].exp[1]; e.healed = v[k].exp[2]; e.hp = v[k].exp[3]; e.lost = v[k].exp[4]; e.baseA = v[k].exp[5]; e.baseD = v[k].exp[6]; e.foeD = v[k].exp[7];
    unsigned long long ke = rankKey(e) >> 48; // 只比級別＋剩血 %（扣血的整數部分容許誤差）
    if ((rankKey(cpu[k]) >> 48) != ke) badRankC++;
    if ((rankKey(gpu[k]) >> 48) != ke) badRankG++;
  }
  printf("%-6s %d 組：最大相對誤差 CPU %.2e、GPU %.2e；名次（級別＋剩血%%）不同 CPU %d、GPU %d\n", name, n, worstC, worstG, badRankC, badRankG);
  cudaFree(dm); cudaFree(dop); cudaFree(dp); cudaFree(dO); cudaFree(dr);
}

template <typename R> void bench(const std::vector<Deck>& v, bool gpu, int threads, unsigned long long n) {
  // 候選池：4096 張，取自檔案裡的我方卡（特性已經裝好）；對手用第一組的
  std::vector<CardT<R>> pool; for (auto& d : v) for (int i = 0; i < 5; i++) if (d.present[i]) pool.push_back(conv<R>(d.my[i]));
  while (pool.size() < 4096) pool.push_back(pool[pool.size() % std::max<size_t>(1, pool.size())]);
  pool.resize(4096);
  CardT<R> opp[5]; for (int i = 0; i < 5; i++) opp[i] = conv<R>(v[0].opp[i]);
  OptsT<R> o = convO<R>(v[0].o);
  unsigned long long best = 0; const unsigned long long seed = 12345;
  auto t0 = std::chrono::high_resolution_clock::now();
  if (gpu) {
    CardT<R>*dp, *dopp; unsigned long long* db;
    CK(cudaMalloc(&dp, sizeof(CardT<R>) * 4096)); CK(cudaMalloc(&dopp, sizeof(CardT<R>) * 5)); CK(cudaMalloc(&db, 8));
    CK(cudaMemcpy(dp, pool.data(), sizeof(CardT<R>) * 4096, cudaMemcpyHostToDevice)); CK(cudaMemcpy(dopp, opp, sizeof(CardT<R>) * 5, cudaMemcpyHostToDevice)); CK(cudaMemset(db, 0, 8));
    int sm = 0; CK(cudaDeviceGetAttribute(&sm, cudaDevAttrMultiProcessorCount, 0));
    kRandom<R><<<sm * 8, 256>>>(dp, dopp, o, 1 << 16, seed, db); CK(cudaDeviceSynchronize()); // 暖機
    CK(cudaMemset(db, 0, 8));
    t0 = std::chrono::high_resolution_clock::now();
    kRandom<R><<<sm * 16, 256>>>(dp, dopp, o, n, seed, db); CK(cudaGetLastError()); CK(cudaDeviceSynchronize());
    CK(cudaMemcpy(&best, db, 8, cudaMemcpyDeviceToHost));
    cudaFree(dp); cudaFree(dopp); cudaFree(db);
  } else {
    std::vector<unsigned long long> bs(threads, 0); std::vector<std::thread> ts;
    for (int t = 0; t < threads; t++) ts.emplace_back([&, t] { unsigned long long b = 0; for (unsigned long long j = t; j < n; j += threads) { unsigned long long k = tryOne<R>(pool.data(), opp, o, seed, j); if (k > b) b = k; } bs[t] = b; });
    for (auto& t : ts) t.join();
    for (auto b : bs) best = std::max(best, b);
  }
  double s = std::chrono::duration<double>(std::chrono::high_resolution_clock::now() - t0).count();
  printf("%s %s%s：%llu 次 %.3f 秒 → %.3g 次／秒；最好 級別 %llu 剩血‰ %llu 扣血 %llu\n", gpu ? "GPU" : "CPU", sizeof(R) == 8 ? "double" : "float", gpu ? "" : (" ×" + std::to_string(threads) + " 執行緒").c_str(),
         n, s, n / s, best >> 58, (best >> 48) & 1023, best & 0xFFFFFFFFFFFFull);
}

int main(int argc, char** argv) {
  if (argc < 3) { fprintf(stderr, "用法見檔頭\n"); return 1; }
  std::string mode = argv[1];
  auto v = readDecks(argv[2]);
  cudaDeviceProp pr; if (cudaGetDeviceProperties(&pr, 0) == cudaSuccess) fprintf(stderr, "GPU: %s（%d 個 SM）\n", pr.name, pr.multiProcessorCount);
  if (mode == "verify") { verify<double>(v, "double"); verify<float>(v, "float"); return 0; }
  if (mode == "bench" && argc >= 7) {
    bool gpu = std::string(argv[3]) == "gpu"; int th = atoi(argv[4]); unsigned long long n = strtoull(argv[5], 0, 10);
    if (std::string(argv[6]) == "float") bench<float>(v, gpu, th, n); else bench<double>(v, gpu, th, n);
    return 0;
  }
  fprintf(stderr, "用法見檔頭\n"); return 1;
}
