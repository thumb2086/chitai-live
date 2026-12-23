// deploy.mjs — chitai-live 部署 script（含 cron trigger）
//
// ═══════════════════════════════════════════════════════════════
// 為什麼要有這個腳本
// ═══════════════════════════════════════════════════════════════
//
// chitai-live 有三個部署目標：
// 1. Next.js 前端 → Cloudflare Pages (livestream-dashboard)
// 2. apps/api (chitai-live-api) → Cloudflare Workers
// 3. apps/groq-api (groq-router-api) → Cloudflare Workers
// 4. apps/chat-worker (chitai-chat-worker) → Cloudflare Workers
//
// 問題：原始碼在 CJK 路徑（05_Archive/misc/EarthOnline-Merged/...）
// - `npm run cf:build` / `npm run cf:deploy` 在 CJK 路徑下 native crash (0xC0000409)
// - Turbopack 不接受指向專案根外的 junction（node_modules 必須 robocopy 真複製）
//
// 解法：同步到 ASCII 路徑 (cl-deploy-ascii) 再部署
//
// 正確流程：
//   1. sync-cl-ascii.cjs：逐檔讀寫同步程式碼（來源 CJK → 目標 ASCII）
//   2. robocopy node_modules：真複製（不能用 junction）
//   3. 從 cl-deploy-ascii 跑 build + 部署
//
// 這個腳本把上述流程自動化，並確保 triggers 也一併部署。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = process.cwd();                    // cl-deploy-ascii (ASCII)
const SRC_ROOT = 'C:/Users/CPXru/Desktop/thumb/05_Archive/misc/EarthOnline-Merged/chitai-live';  // CJK 來源
const LOG = path.join(ROOT, 'chitai-deploy.log');
const STAGE = path.join(os.tmpdir(), 'opencode', 'cl-deploy-stage');

const ONLY_SCRIPT = process.argv.includes('--script-only');
const SKIP_SYNC = process.argv.includes('--skip-sync');
const SKIP_ROBOCOPY = process.argv.includes('--skip-robocopy');

// ── 工具函式 ──
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
}

function run(label, args, cwd = ROOT) {
  log(`▶ ${label}: ${args.join(' ')}`);
  const r = spawnSync(args[0], args.slice(1), {
    cwd,
    encoding: 'utf8',
    maxBuffer: 100 * 1024 * 1024,
    shell: true,  // Windows 上需要 shell:true 才能跑 .cmd
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  if (r.error) {
    log(`✗ ${label} 無法啟動：${r.error.code || ''} ${r.error.message}`);
    return false;
  }
  if (r.status !== 0) {
    log(`✗ ${label} 失敗 (exit=${r.status})`);
    return false;
  }
  log(`✓ ${label} 成功`);
  return true;
}

function copyDir(src, dst, skip = new Set()) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d, skip);
    else if (entry.isSymbolicLink()) { /* 跳過 symlink */ }
    else fs.copyFileSync(s, d);
  }
}

// ── 同步 CJK 來源到 ASCII 部署目錄 ──
function syncFromSource() {
  if (SKIP_SYNC) {
    log('⚠ --skip-sync：跳過 CJK 同步');
    return true;
  }

  log(`▶ 同步程式碼：${SRC_ROOT} → ${ROOT}`);

  const SKIP_DIRS = new Set([
    'node_modules', '.git', '.next', '.open-next', '.wrangler',
    '.turbo', 'dist', 'build', 'out', 'scripts/_archive', 'tools/_archive',
  ]);
  const SKIP_FILES = new Set(['.DS_Store', 'chitai-deploy.log', 'zixi-deploy.log']);

  if (!fs.existsSync(SRC_ROOT)) {
    log(`✗ 找不到來源目錄：${SRC_ROOT}`);
    return false;
  }

  let n = 0;
  function walk(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      if (e.isFile() && SKIP_FILES.has(e.name)) continue;
      const s = path.join(src, e.name);
      const d = path.join(dst, e.name);
      if (e.isDirectory()) { walk(s, d); continue; }
      try {
        fs.copyFileSync(s, d);
        n++;
      } catch (err) {
        log(`  跳過 ${path.relative(SRC_ROOT, s)} (${err.code})`);
      }
    }
  }

  walk(SRC_ROOT, ROOT);
  log(`✓ 同步 ${n} 個檔案完成`);

  // .next / out 清掉，重新 build
  for (const d of ['.next', 'out']) {
    const p = path.join(ROOT, d);
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
  return true;
}

// ── robocopy node_modules ──
function robocopyNodeModules() {
  if (SKIP_ROBOCOPY) {
    log('⚠ --skip-robocopy：跳過 node_modules 複製');
    return true;
  }

  const srcModules = path.join(SRC_ROOT, 'node_modules');
  const dstModules = path.join(ROOT, 'node_modules');

  if (!fs.existsSync(srcModules)) {
    log(`⚠ 來源 node_modules 不存在：${srcModules}`);
    return true; // 不算失敗，可能已經有了
  }

  log(`▶ 複製 node_modules：${srcModules} → ${dstModules}`);
  const r = spawnSync('robocopy', [
    srcModules, dstModules,
    '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'
  ], { encoding: 'utf8', shell: true, maxBuffer: 50 * 1024 * 1024 });

  // robocopy exit codes: 0=success, 1=success with copied files, 2=extra files, 3=1+2, etc. ≥8 = error
  if (r.status >= 8) {
    log(`✗ robocopy 失敗 (exit=${r.status})`);
    const out = ((r.stdout || '') + (r.stderr || '')).slice(-500);
    if (out) console.log(out);
    return false;
  }
  log('✓ node_modules 複製完成');
  return true;
}

// ── 確保 staging 目錄的 node_modules（部署用）──
function ensureStagingNodeModules() {
  if (!fs.existsSync(path.join(ROOT, 'node_modules'))
      || !fs.existsSync(path.join(ROOT, 'apps', 'api', 'node_modules'))
      || !fs.existsSync(path.join(ROOT, 'apps', 'groq-api', 'node_modules'))
      || !fs.existsSync(path.join(ROOT, 'apps', 'chat-worker', 'node_modules'))) {
    log('▶ 安裝/檢查部署目錄的 node_modules');
    for (const dir of [
      ROOT,
      path.join(ROOT, 'apps', 'api'),
      path.join(ROOT, 'apps', 'groq-api'),
      path.join(ROOT, 'apps', 'chat-worker'),
    ]) {
      if (!fs.existsSync(path.join(dir, 'package.json'))) continue;
      const r = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'],
        { cwd: dir, encoding: 'utf8', shell: true, maxBuffer: 100 * 1024 * 1024 });
      if (r.status !== 0) {
        log(`✗ ${dir} npm install 失敗`);
        return false;
      }
    }
  }
  return true;
}

// ── Build Next.js 前端 ──
function buildFrontend() {
  log(`▶ Build 前端 (Next.js 靜態導出)`);
  const r = spawnSync('npm', ['run', 'build'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 100 * 1024 * 1024,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  if (r.status !== 0) {
    log('✗ 前端 build 失敗');
    return false;
  }
  log('✓ 前端 build 成功');
  return true;
}

// ── 部署前端到 Pages ──
function deployFrontend() {
  log(`▶ 部署前端到 Cloudflare Pages (livestream-dashboard)`);
  const r = spawnSync('npx', ['wrangler', 'pages', 'deploy', 'out', '--project-name=livestream-dashboard', '--branch=main'], {
    cwd: ROOT,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 100 * 1024 * 1024,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  if (r.status !== 0) {
    log('✗ Pages 部署失敗');
    return false;
  }
  log('✓ Pages 部署成功');
  return true;
}

// ── 部署 Worker ──
function deployWorker(name, dir) {
  const label = `部署 Worker: ${name}`;
  const workerDir = path.join(ROOT, dir);
  const configFile = fs.existsSync(path.join(workerDir, 'wrangler.jsonc')) ? 'wrangler.jsonc' : 'wrangler.toml';
  log(`▶ ${label} (${dir}) [${configFile}]`);
  const r = spawnSync('npx', ['wrangler', 'deploy', '--config', configFile, '--env', 'production'], {
    cwd: workerDir,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 100 * 1024 * 1024,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  if (r.status !== 0) {
    log(`✗ ${label} 失敗`);
    return false;
  }
  log(`✓ ${label} 成功`);
  return true;
}

// ── 部署 triggers (cron) ──
function deployTriggers(name, dir) {
  const label = `部署 triggers: ${name}`;
  const workerDir = path.join(ROOT, dir);
  const configFile = fs.existsSync(path.join(workerDir, 'wrangler.jsonc')) ? 'wrangler.jsonc' : 'wrangler.toml';
  log(`▶ ${label} [${configFile}]`);
  const r = spawnSync('npx', ['wrangler', 'triggers', 'deploy', '--config', configFile, '--env', 'production'], {
    cwd: workerDir,
    encoding: 'utf8',
    shell: true,
    maxBuffer: 50 * 1024 * 1024,
  });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (out) console.log(out);
  // triggers deploy 失敗不算整體失敗（可能這個 Worker 沒有 cron）
  if (r.status !== 0) {
    log(`⚠ ${label} 失敗或無 triggers (exit=${r.status})`);
  } else {
    log(`✓ ${label} 成功`);
  }
  return true;
}

// ── 主流程 ──
log('═══════════════════════════════════════');
log('chitai-live 部署開始');
log(`專案路徑：${ROOT}`);
log(`來源路徑：${SRC_ROOT}`);
log('═══════════════════════════════════════');

try {
  // 1. 同步 CJK 來源
  if (!syncFromSource()) process.exit(1);

  // 2. robocopy node_modules
  if (!robocopyNodeModules()) process.exit(1);

  // 3. 確保部署目錄有 node_modules
  if (!ensureStagingNodeModules()) process.exit(1);

  // 4. Build 前端
  if (!buildFrontend()) process.exit(1);

  // 5. 部署前端到 Pages
  if (!deployFrontend()) process.exit(1);

  // 6. 部署三個 Workers
  const workers = [
    { name: 'chitai-live-api', dir: 'apps/api' },
    { name: 'groq-router-api', dir: 'apps/groq-api' },
    { name: 'chitai-chat-worker', dir: 'apps/chat-worker' },
  ];

  for (const w of workers) {
    if (!deployWorker(w.name, w.dir)) process.exit(1);
    deployTriggers(w.name, w.dir); // triggers 失敗不阻斷
  }

  log('');
  log('═══════════════════════════════════════');
  log('✓ chitai-live 全部部署完成');
  log('═══════════════════════════════════════');
  log('');
  log('⚠ 如果你剛剛跑過 `wrangler secret put`：');
  log('   那個操作只會部署 script，trigger 可能脫鉤。');
  log('   本腳本已重新部署 triggers，建議跑 health 確認 cron 在動。');

} catch (err) {
  log(`✗ 部署過程拋出例外：${err.message}`);
  process.exit(1);
}