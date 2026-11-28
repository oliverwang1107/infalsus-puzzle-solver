// 編桌面版（Rust），參數見 scripts/rust-env.js
'use strict';
const { spawnSync } = require('child_process'); const path = require('path');
const root = path.join(__dirname, '..');
const r = spawnSync('cargo', ['build', '--release', '--manifest-path', 'desktop/Cargo.toml'], { cwd: root, stdio: 'inherit', env: require('./rust-env')() });
process.exit(r.status === null ? 1 : r.status);
