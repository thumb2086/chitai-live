const fs = require('fs');
const path = require('path');

const root = __dirname.replace(/\\scripts$/, '');
const standaloneBase = path.join(root, '.next', 'standalone');
const srcNested = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next');
const destBase = path.join(standaloneBase, '.next');

function copyDirSync(src, dest) {
  if (!fs.existsSync(src)) return;
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirSync(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
  console.log(`Copied dir: ${src} -> ${dest}`);
}

console.log('=== Fixing standalone paths for OpenNext on Windows ===');

// Copy entire .next directory structure
const srcNext = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next');
const destNext = path.join(standaloneBase, '.next');

if (fs.existsSync(srcNext)) {
  copyDirSync(srcNext, destNext);
  console.log('✅ Full .next structure copied');
} else {
  console.error('❌ Source .next not found:', srcNext);
  process.exit(1);
}

// Also copy BUILD_ID to standalone root
const srcBuildId = path.join(standaloneBase, 'CPXru', 'cl-deploy-ascii', '.next', 'BUILD_ID');
const destBuildId = path.join(standaloneBase, 'BUILD_ID');
if (fs.existsSync(srcBuildId)) {
  fs.copyFileSync(srcBuildId, destBuildId);
  console.log('Copied BUILD_ID to standalone root');
}

console.log('✅ Standalone paths fixed for OpenNext');