#!/usr/bin/env node
/**
 * 构建 dsh（deepseek-harness）：apply Electron 兼容 patch + 安装依赖 + 构建产物。
 *
 * 用法：npm run build:dsh
 * 前置：dsh 与本工程同级目录（../deepseek-harness），git 仓库。
 */
import { execSync } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const dshRoot = resolve(desktopRoot, '../deepseek-harness');
// 补丁按 dsh 版本分目录存放；当前构建基于 dsh dsh-v0.3.0-rc.5。
const patchDir = resolve(desktopRoot, 'patches/dsh-v0.3.0-rc.5');
const patchFiles = [
  resolve(patchDir, 'dsh-disable-hmr.patch'),
  resolve(patchDir, 'dsh-disable-native-picker.patch'),
  resolve(patchDir, 'dsh-disable-welcome-notice.patch'),
  // Electron 打包态锁了 RunAsNode fuse，process.execPath 不能重入为 Node runner；
  // 该补丁让 Windows Job runner 在 Electron 下让位给上游直接 spawn 回退路径。
  resolve(patchDir, 'dsh-subprocess-electron-fallback.patch'),
  // Windows ACL 沙箱 runner 也必须由真实 Node 执行（无直接 spawn 等价物）；
  // 该补丁让 runner 的 node 可执行文件接受 DSH_SANDBOX_NODE_EXECUTABLE 覆盖。
  resolve(patchDir, 'dsh-sandbox-electron-node.patch'),
  // RunAsNode fuse 关闭后，Linux/macOS 的 systemd-scope/PTY runner 同样不能用
  // process.execPath（Electron 二进制）重入为 Node；该补丁让 spawnRunnerInvocation 在
  // Electron 环境改用 DSH_SANDBOX_NODE_EXECUTABLE 指向的随包真实 Node（三平台统一）。
  resolve(patchDir, 'dsh-subprocess-electron-node.patch'),
];

// pnpm/tsdown 在无 TTY 时中止模块重建与依赖检查，故设 CI 使其自动处理
process.env.CI = process.env.CI ?? 'true';
process.env.npm_config_confirm_modules_purge = 'false';
process.env.COREPACK_ENABLE_DOWNLOAD_PROMPT = '0';

function run(cmd, cwd) {
  console.log(`\n> ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

/** 静默执行，返回是否成功。 */
function runQuiet(cmd, cwd) {
  try {
    execSync(cmd, { cwd, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

// 0. 校验前置
if (!existsSync(dshRoot)) {
  console.error(`[build-dsh] dsh 未找到: ${dshRoot}`);
  process.exit(1);
}

// 0.4 CUA Windows 原生 helper（上游 rc.3 起 CUA 默认启用）：源码检出不生成
//     `cua-windows/native/bin`，从官方 npm 包物化，避免装配后启动时 cua-windows 激活失败。
run('node scripts/stage-cua-windows.mjs', desktopRoot);

// 0.5 清理 vendor 残留（collect/deploy 历史错误产物，会被 tsdown 的 vendor/* glob 匹配
//     并导致 build 报 dsh-root entry 失败）。vendor/ 下的真实包都带 package.json，
//     缺失者即残留空壳（如 vendor/dsh-desktop、vendor/dsh-desktop-hos）。嵌套包组
//     （如 vendor/im/ 无顶层 package.json，但 im/core 等子目录是真实包）须递归探测，
//     否则会被误删导致 Typer 解析 cordis-plugin-im-core 失败。
const vendorDir = resolve(dshRoot, 'vendor');
if (existsSync(vendorDir)) {
  /** vendor/<name> 内任一层（自身或一层子目录）存在 package.json 即视为真实包组。 */
  const looksReal = (dir) =>
    existsSync(resolve(dir, 'package.json'))
    || readdirSync(dir, { withFileTypes: true }).some(
      (entry) => entry.isDirectory() && existsSync(resolve(dir, entry.name, 'package.json')),
    );
  for (const entry of readdirSync(vendorDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const junk = resolve(vendorDir, entry.name);
    if (looksReal(junk)) continue;
    rmSync(junk, { recursive: true, force: true });
    console.log(`[build-dsh] 清理 vendor 残留: vendor/${entry.name}`);
  }
}

// 1. apply patches（幂等：--reverse --check 成功即已应用，跳过）
for (const patchFile of patchFiles) {
  if (!existsSync(patchFile)) {
    console.error(`[build-dsh] patch 未找到: ${patchFile}`);
    process.exit(1);
  }
  const applied = runQuiet(`git apply --reverse --check "${patchFile}"`, dshRoot);
  if (applied) {
    console.log(`[build-dsh] patch 已应用: ${basename(patchFile)}`);
  } else {
    try {
      run(`git apply "${patchFile}"`, dshRoot);
    } catch {
      console.error(`[build-dsh] patch 应用失败（可能与 dsh 版本冲突）: ${basename(patchFile)}`);
      process.exit(1);
    }
  }
}

// 2. 安装依赖（node_modules 缺失时）
if (!existsSync(resolve(dshRoot, 'node_modules'))) {
  run('corepack pnpm install', dshRoot);
}

// 3. 构建产物（native addon + host lib + client lib + web dist）
// 先编译当前 host 平台的 flock Node-API 原生模块：node-addon-system 的平台包以
// workspace:~ 引用，pnpm install 物化的是空壳（无 bin/），其 bin/glibc|musl/system.node
// 必须经 build:native-system 现编译，否则会话持久化 lease 加载原生锁时会因缺模块崩溃。
// --host-addon-only 仅产出当前 host 的 glibc .node（无需 musl-gcc）；Windows 无平台包，
// build.ts 检测到非 linux/darwin 会以 exit 0 安全跳过。上游 test/bench 均此前置该步骤。
run('corepack pnpm run build:native-system', dshRoot);
run('corepack pnpm run build:lib:host', dshRoot);
run('corepack pnpm run build:lib:client', dshRoot);
run('corepack pnpm run build:web', dshRoot);

// 4. 构建 dsh-market（插件市场，同级 ../dsh-market 源码引用）
const marketRoot = resolve(desktopRoot, '../dsh-market');
if (existsSync(marketRoot)) {
  if (!existsSync(resolve(marketRoot, 'node_modules'))) {
    run('npm install', marketRoot);
  }
  run('npm run build', marketRoot);
  console.log('\n[build-dsh] dsh-market 构建完成（lib + client）');
} else {
  console.warn(`\n[build-dsh] dsh-market 未找到，跳过: ${marketRoot}`);
}

// 5. Host 子进程入口随 dsh-dist 携带（打包态主进程从 resources/dsh-dist 解析；
//    开发态在工程 scripts/）。
const launcherSrc = resolve(desktopRoot, 'scripts', 'host-launcher.mjs');
const launcherDest = resolve(desktopRoot, 'dsh-dist', 'host-launcher.mjs');
if (existsSync(launcherSrc)) {
  mkdirSync(resolve(desktopRoot, 'dsh-dist'), { recursive: true });
  copyFileSync(launcherSrc, launcherDest);
  console.log('[build-dsh] 已复制 host-launcher.mjs → dsh-dist');
} else {
  console.warn(`[build-dsh] host-launcher.mjs 未找到: ${launcherSrc}`);
}

console.log('\n[build-dsh] 完成：dsh lib host/client + web dist + dsh-market 已就绪');
