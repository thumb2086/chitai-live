// 靜態導出時 Next 會把 RSC payload 寫成巢狀資料夾：
//   out/dashboard/membership/__next.dashboard/membership/__PAGE__.txt
// 但瀏覽器預取時要求的是點號檔名：
//   /dashboard/membership/__next.dashboard.membership.__PAGE__.txt
// 兩者不一致 → 每次導覽都在 console 留下 404。這裡在建置後攤平，
// 讓實際檔案與瀏覽器請求的路徑一致。對已經正確的輸出是 no-op（0 個檔案）。
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.join(process.cwd(), 'out');
let moved = 0;
let skipped = 0;

function removeEmpty(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) removeEmpty(path.join(dir, e.name));
  }
  if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function flattenRscDir(parent, dir, prefix) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      flattenRscDir(parent, p, prefix + '.' + e.name);
      continue;
    }
    const target = path.join(parent, prefix + '.' + e.name);
    if (fs.existsSync(target)) {
      skipped++;
      continue;
    }
    fs.renameSync(p, target);
    moved++;
  }
}

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (e.name.startsWith('__next.')) {
      flattenRscDir(dir, p, e.name);
      removeEmpty(p);
    } else {
      walk(p);
    }
  }
}

if (!fs.existsSync(OUT)) {
  console.error('flatten-rsc: out/ 不存在，先執行 next build');
  process.exit(1);
}
walk(OUT);
console.log(`flatten-rsc: 攤平 ${moved} 個 RSC payload 檔案${skipped ? `（跳過 ${skipped} 個已存在）` : ''}`);
