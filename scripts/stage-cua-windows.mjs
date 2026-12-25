#!/usr/bin/env node
/**
 * 物化 Computer Use 的 Windows 原生 helper（上游 rc.3 起 CUA 默认启用）。
 *
 * 背景：deepseek-harness 源码检出里 `packages/computer-use/cua-windows/native/bin` 被
 * 上游 `.gitignore` 忽略，本机/CI 没有 .NET SDK 时不会生成 `dsh-cua-windows.exe`。
 * 装配后的 Host 会在启动时探测 `native/bin/<arch>/dsh-cua-windows.exe`，缺失导致
 * `cua-windows` 行激活失败（warning: 1 entry did not activate）。
 *
 * 这里从 npm 官方发布包 `@deepseek-ai/dsh-cua-windows@<上游 package.json version>`
 * 校验 registry 返回的 dist.integrity 后解压 `native/bin/win-x64` 到上游包目录
 * （该目录本身被上游 gitignore，不污染仓库）。
 * 幂等：helper 存在且 `.staged-version` 匹配版本/架构即跳过；非 Windows 平台跳过。
 * 说明：integrity 来自 npm registry 元数据，可防传输损坏；CI/本地构建需要可访问 npm registry。
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkgDir = resolve(desktopRoot, '../deepseek-harness/packages/computer-use/cua-windows');
const pkgJson = join(pkgDir, 'package.json');

if (process.platform !== 'win32') {
  console.log('[stage-cua-windows] 非 Windows 平台，跳过');
  process.exit(0);
}
if (!existsSync(pkgJson)) {
  console.error(`[stage-cua-windows] 找不到上游 cua-windows 包：${pkgJson}`);
  process.exit(1);
}

const version = JSON.parse(readFileSync(pkgJson, 'utf8')).version;
const arch = process.arch === 'arm64' ? 'win-arm64' : 'win-x64';
const helperRel = join('native', 'bin', arch, 'dsh-cua-windows.exe');
const helperDest = join(pkgDir, helperRel);
const stampFile = join(pkgDir, 'native', 'bin', '.staged-version');
const stamp = `${version}/${arch}`;
let stamped = '';
try { stamped = readFileSync(stampFile, 'utf8').trim(); } catch { stamped = ''; }

if (existsSync(helperDest) && statSync(helperDest).size > 0 && stamped === stamp) {
  console.log(`[stage-cua-windows] 已就绪：${helperRel}（${version}）`);
  process.exit(0);
}
if (arch !== 'win-x64') {
  console.error(`[stage-cua-windows] npm 发布包仅含 win-x64 helper，当前架构 ${arch} 需要 .NET SDK 从源码构建`);
  process.exit(1);
}

function integrityOf(buffer) {
  return 'sha512-' + createHash('sha512').update(buffer).digest('base64');
}

async function fetchBuffer(url, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (error) {
      lastError = error;
      console.warn(`[stage-cua-windows] 下载失败（第 ${attempt}/${attempts} 次）：${error.message}`);
    }
  }
  throw lastError;
}

const metaUrl = `https://registry.npmjs.org/@deepseek-ai/dsh-cua-windows/${version}`;
const meta = JSON.parse((await fetchBuffer(metaUrl)).toString('utf8'));
const tarballUrl = meta?.dist?.tarball;
const expectedIntegrity = meta?.dist?.integrity;
if (typeof tarballUrl !== 'string' || typeof expectedIntegrity !== 'string') {
  console.error(`[stage-cua-windows] npm 元数据缺少 dist.tarball/integrity（${metaUrl}）`);
  process.exit(1);
}

const archive = await fetchBuffer(tarballUrl);
const actualIntegrity = integrityOf(archive);
if (actualIntegrity !== expectedIntegrity) {
  console.error(`[stage-cua-windows] tarball 完整性校验失败：期望 ${expectedIntegrity}，实际 ${actualIntegrity}`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), 'dsh-cua-windows-'));
try {
  const tgz = join(tmp, 'pkg.tgz');
  writeFileSync(tgz, archive);
  execFileSync('tar', ['-xzf', 'pkg.tgz', '-C', '.'], { cwd: tmp, stdio: 'inherit' });
  const source = join(tmp, 'package', 'native', 'bin', arch);
  if (!existsSync(join(source, 'dsh-cua-windows.exe'))) {
    throw new Error(`npm 包缺少 native/bin/${arch}/dsh-cua-windows.exe`);
  }
  const destDir = dirname(helperDest);
  rmSync(destDir, { recursive: true, force: true });
  cpSync(source, destDir, { recursive: true, dereference: true });
  writeFileSync(stampFile, `${stamp}\n`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (!existsSync(helperDest) || statSync(helperDest).size === 0) {
  console.error(`[stage-cua-windows] 物化后仍缺少 helper：${helperDest}`);
  process.exit(1);
}
console.log(`[stage-cua-windows] 已物化 ${helperRel}（@deepseek-ai/dsh-cua-windows@${version}，${statSync(helperDest).size} B）`);
