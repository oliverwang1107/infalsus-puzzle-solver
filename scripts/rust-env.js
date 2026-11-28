// 編 Rust 時把家目錄從成品裡拿掉：錯誤訊息用的原始碼路徑會被編進 exe／wasm，不處理的話會帶著使用者名稱
'use strict';
const os = require('os'); const path = require('path');
module.exports = function rustEnv(extra = []) {
  const home = os.homedir();
  const rustup = process.env.RUSTUP_HOME || path.join(home, '.rustup');
  const cargo = process.env.CARGO_HOME || path.join(home, '.cargo');
  // 同一個路徑符合多條時，rustc 取最後一條：範圍小的放後面
  const flags = [`--remap-path-prefix=${home}=home`, `--remap-path-prefix=${rustup}=rustup`, `--remap-path-prefix=${cargo}=cargo`, ...extra];
  return { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\x1f') };
};
