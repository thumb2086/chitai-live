const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = 'C:\\Users\\CPXru\\cl-deploy-ascii';

console.log('=== Step 1: Next.js Build ===');
try {
  execSync('npm run build', { cwd: root, stdio: 'inherit' });
  console.log('✅ Next.js build success');
} catch (e) {
  console.error('❌ Next.js build failed');
  process.exit(1);
}

console.log('=== Step 2: Fix standalone paths ===');
try {
  execSync('node scripts/fix-standalone.js', { cwd: root, stdio: 'inherit' });
  console.log('✅ Standalone fix applied');
} catch (e) {
  console.error('❌ Standalone fix failed');
  process.exit(1);
}

console.log('=== Step 3: OpenNext Cloudflare build (may fail) ===');
try {
  execSync('npx opennextjs-cloudflare build', { cwd: root, stdio: 'inherit' });
  console.log('✅ OpenNext build success');
} catch (e) {
  console.log('⚠️ OpenNext build failed (expected on Windows), continuing with manual patch...');
}

console.log('=== Step 4: Manual patch .open-next output ===');
const openNextDir = path.join(root, '.open-next');
const cloudflareDir = path.join(openNextDir, 'cloudflare');

// Ensure cloudflare dir exists
if (!fs.existsSync(cloudflareDir)) {
  fs.mkdirSync(cloudflareDir, { recursive: true });
}

// Copy all needed files from standalone to cloudflare
const standaloneBase = path.join(root, '.next', 'standalone');
const srcNested = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next');
const destBase = path.join(openNextDir, '.next');

const filesToCopy = [
  'BUILD_ID',
  'required-server-files.json',
  'server/pages-manifest.json',
  'server/app-build-manifest.json',
  'server/react-loadable-manifest.json',
  'server/middleware-manifest.json',
  'server/middleware-build-manifest.json',
];

function copyIfExists(src, dest) {
  if (fs.existsSync(src)) {
    const destDir = path.dirname(dest);
    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }
    fs.copyFileSync(src, dest);
    console.log(`  Copied: ${path.relative(root, src)} -> ${path.relative(root, dest)}`);
    return true;
  }
  return false;
}

let copied = 0;
for (const file of filesToCopy) {
  const src = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next', file);
  const dest = path.join(destBase, file);
  if (copyIfExists(src, dest)) copied++;
}

// Also copy to cloudflare dir for good measure
const cloudflareNext = path.join(cloudflareDir, '.next');
for (const file of ['BUILD_ID', 'required-server-files.json']) {
  const src = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next', file);
  const dest = path.join(cloudflareNext, file);
  if (copyIfExists(src, dest)) copied++;
}

console.log(`=== Manual patch complete: ${copied} files copied ===`);

console.log('=== Step 5: Create worker.js entry point ===');
const workerSrc = path.join(openNextDir, 'worker.js');
if (!fs.existsSync(workerSrc)) {
  // Try to find it in cloudflare dir
  const cloudflareWorker = path.join(cloudflareDir, 'worker.js');
  if (fs.existsSync(cloudflareWorker)) {
    fs.copyFileSync(cloudflareWorker, workerSrc);
    console.log('  Copied worker.js from cloudflare/');
  } else {
    // Create minimal worker.js
    const workerContent = `import { createRequestHandler } from '@opennextjs/cloudflare';
import * as app from './.open-next/cloudflare/app.js';

export default {
  async fetch(request, env, ctx) {
    return createRequestHandler(app)(request, env, ctx);
  }
};`;
    fs.writeFileSync(workerSrc, workerContent);
    console.log('  Created minimal worker.js');
  }
}

console.log('=== Step 6: Deploy with Wrangler ===');
try {
  execSync('npx wrangler deploy --config wrangler.jsonc', { cwd: root, stdio: 'inherit' });
  console.log('✅ Deployment success!');
} catch (e) {
  console.error('❌ Deployment failed:', e.message);
  process.exit(1);
}