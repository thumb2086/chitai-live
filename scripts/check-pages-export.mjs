// 在 flatten-rsc.mjs 之後執行；只讀本次建置，不連正式站。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const read = file => readFileSync(file, 'utf8');
const build = read('.next/BUILD_ID').trim();
const { routes } = JSON.parse(read('.next/prerender-manifest.json'));
assert(build && routes['/'] && routes['/donate'], '建置代號、首頁或斗內入口缺漏');

// Pages 按順序選規則。先保留資料檔與正規網址，再讓新舊名稱共用固定入口。
const rules = read('out/_redirects').split(/\r?\n/)
  .map(line => line.trim().replace(/\s+/g, ' '))
  .filter(line => /^\/(?:donate\/|\*|:)/.test(line));
assert.deepEqual(rules.slice(0, 4), [
  '/donate/:file.txt /donate/:file.txt 200',
  '/donate/:file.html /donate/:file.html 200',
  '/donate/:name /donate 200',
  '/donate/:name/ /donate 200',
], '斗內改寫規則缺漏、順序錯誤或遭前面的規則攔截');

// 同一版的檔案也可能放錯位置，或只複製了一部分。直接核對匯出前後的位元組。
const verified = new Set();
function verifyCopy(source, target) {
  const bytes = readFileSync(`out/${target}`);
  assert(bytes.length && bytes.equals(readFileSync(source)), `${target} 空白或與 ${source} 不符`);
  verified.add(target);
  return bytes;
}

for (const [source, prefix] of [['.next/static', '_next/static/'], ['public', '']]) {
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = `${entry.parentPath}/${entry.name}`.replaceAll('\\', '/');
    const target = prefix + file.slice(source.length + 1);
    verifyCopy(file, target);
  }
}

let htmlCount = 0, dataCount = 0;
function check(file, source) {
  const text = verifyCopy(`.next/server/app/${source}`, file).toString('utf8');
  assert(text.includes(build), `${file} 缺少本次建置代號，可能混入舊版`);
  if (file.endsWith('.html')) {
    htmlCount++;
    assert(/<script\b[^>]* src="\/_next\//.test(text), `${file} 缺少程式檔`);
    assert(/<link\b[^>]* rel="stylesheet"/.test(text), `${file} 缺少樣式表`);
    if (file === 'donate.html') assert(text.includes('data-pc-public="donate"'), '斗內入口內容錯誤');
  } else {
    dataCount++;
  }
  // 同時檢查 HTML 和用戶端導覽資料中的引用，排除版本查詢參數。
  for (const [url] of text.matchAll(/\/(?:_next\/static|css)\/[\w./$~-]+\.(?:js|css|woff2|svg)\b/g)) {
    assert(verified.has(url.slice(1)), `${file} 引用不存在的 ${url}`);
  }
}

// 從清單逐一核對，才能發現整頁消失。全域錯誤元件沒有獨立匯出頁。
check('404.html', '_not-found.html');
for (const [route, entry] of Object.entries(routes)) {
  if (route === '/_global-error') continue;
  const dir = route === '/' ? '' : `${route.slice(1)}/`;
  const base = route === '/' ? 'index' : route.slice(1);
  if (entry.routeType === 'route') {
    verifyCopy(`.next/server/app/${base}.body`, base);
    continue;
  }
  check(`${base}.html`, `${base}.html`);
  check(`${base}.txt`, `${base}.rsc`);
  const segments = readdirSync(`.next/server/app/${base}.segments`, { recursive: true })
    .filter(name => name.endsWith('.segment.rsc'));
  assert(segments.includes('_tree.segment.rsc') && segments.some(name => name.endsWith('__PAGE__.segment.rsc')),
    `${route} 缺少路由樹或頁面分段`);
  for (const segment of segments) {
    const flat = segment.replace(/[\\/]/g, '.').replace(/\.segment\.rsc$/, '.txt');
    check(`${dir}__next.${flat}`, `${base}.segments/${segment}`);
  }
}
// 反向查核，避免已移除的創作者頁面或舊版導覽資料跟著部署。
for (const name of readdirSync('out', { recursive: true })) {
  if (/\.(html|txt)$/.test(name)) assert(verified.has(name.replaceAll('\\', '/')), `多出未列入本次建置的 ${name}`);
}
console.log(`匯出檢查通過：${verified.size} 個檔案（含 ${htmlCount} 份 HTML、${dataCount} 份導覽資料）、4 條斗內規則`);
