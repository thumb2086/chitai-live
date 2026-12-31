// 唯讀巡檢：不登入、不點斗內。以 NODE_PATH 指向已安裝 playwright 的 node_modules。
// node scripts/check-donate-live.mjs [chromium|chrome|msedge]
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const channel = process.argv[2] ?? 'chromium';
const origin = 'https://www.zixilive.dpdns.org';
const summary = 'https://api.zixilive.dpdns.org/api/v1/donations/public-summary';
const cases = [
  ['/donate'],
  ['/donate/thumb', 'thumb'],
  ['/donate/@thumb', 'thumb'],
  ['/donate/thumb/', 'thumb'],
  ['/donate/thumb2086', 'thumb2086', true],
  ['/donate/nobody_qa_123', 'nobody_qa_123', true],
];

// 先從導覽資料取建置代號，避免兩份舊 HTML 互相比對也能通過。
async function checkData() {
  const get = path => fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  let build;
  for (const path of ['/donate.txt', '/donate/thumb.txt', '/donate/__next._tree.txt', '/donate/thumb/__next._tree.txt']) {
    const response = await get(path);
    assert.equal(response.status, 200, `${path} 狀態錯誤`);
    assert.match(response.headers.get('content-type') ?? '', /^text\/plain\b/, `${path} 未回傳文字資料`);
    const id = (await response.text()).match(/"b":"([\w-]+)"/)?.[1];
    assert(id, `${path} 缺少建置代號`);
    build ??= id;
    assert.equal(id, build, `${path} 版本不同`);
  }
  const redirect = await get('/donate/thumb.html');
  assert.equal(redirect.status, 308, '舊網址應重新導向');
  assert.equal(new URL(redirect.headers.get('location'), origin).href, `${origin}/donate/thumb`, '導向遺失創作者名稱');
  console.log('4 份導覽資料版本一致，.html 導向正確');
  return build;
}

// 查詢參數會改變快取結果。每次都從全新瀏覽環境直接開原網址。
async function check(page, [path, creator, missing]) {
  const errors = new Set(), assets = new Set(), summaries = [];
  const types = { script: /javascript/i, stylesheet: /^text\/css/i, font: /^font\//i };
  page.on('pageerror', error => errors.add(`頁面例外 ${error.name}`));
  page.on('requestfailed', request => {
    if (types[request.resourceType()]) errors.add(`載入失敗 ${new URL(request.url()).pathname}`);
  });
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin + url.pathname === summary) summaries.push(response);
    const type = response.request().resourceType();
    if (!types[type] || url.origin !== origin) return;
    if (!response.ok() || !types[type].test(response.headers()['content-type'])) {
      errors.add(`${response.status()} ${type} ${url.pathname} 狀態或格式錯誤`);
    }
    assets.add(url.pathname);
  });
  const doc = await page.goto(origin + path, { waitUntil: 'networkidle', timeout: 25000 });
  assert.equal(doc?.status(), 200, '文件未回傳 200');
  assert.equal(page.url(), origin + path, '改寫後網址變更');
  assert.equal(errors.size, 0, [...errors].join('、'));
  assert((await doc.text()).includes(build), 'HTML 與導覽資料版本不同');
  assert([...assets].some(url => url.endsWith('.js')) && [...assets].some(url => url.endsWith('.css')), '程式或樣式表未載入');
  assert.equal(summaries.length, creator ? 1 : 0, '公開摘要請求數量不符');
  const button = page.getByRole('button', { name: '用 ZIXI 帳號斗內', exact: true });
  if (creator) {
    const [response] = summaries;
    assert.equal(new URL(response.url()).searchParams.get('creator'), creator, '收款人不符');
    assert.equal(response.status(), missing ? 404 : 200, '公開摘要狀態錯誤');
    const json = await response.json();
    if (missing) {
      assert.equal(json.error, 'CREATOR_NOT_FOUND');
      assert(await page.getByText(/找不到這位創作者/).isVisible(), '未顯示查無創作者');
    } else {
      assert(json.success && json.data, '公開摘要內容錯誤');
      assert(await button.isVisible() && await button.isEnabled(), '斗內按鈕無法使用');
    }
  } else {
    assert(await page.getByText('請從創作者的斗內連結進入。').isVisible(), '未顯示入口說明');
  }
  assert.equal(await button.isVisible(), Boolean(creator && !missing), '斗內按鈕顯示狀態錯誤');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, `水平溢出 ${overflow}px`);
  return assets;
}

const build = await checkData();
const browser = await chromium.launch(channel === 'chromium' ? {} : { channel });
console.log(`${channel} ${browser.version()}`);
let failed = 0;
try {
  for (const width of [360, 1440]) {
    let entry;
    for (const test of cases) {
      const page = await browser.newPage({
        viewport: { width, height: width === 360 ? 800 : 900 },
        isMobile: width === 360, hasTouch: width === 360,
      });
      try {
        const assets = await check(page, test);
        if (test[0] === '/donate') entry = assets;
        else assert.deepEqual(assets, entry, '載入的資源與固定入口不同');
        console.log(`[${width}] ${test[0]} 通過，同站資源 ${assets.size} 個`);
      } catch (error) {
        failed++;
        console.error(`[${width}] ${test[0]} ${error.message.split('\n')[0]}`);
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
}
console.log(`檢查 ${cases.length * 2} 項，失敗 ${failed} 項`);
if (failed) process.exitCode = 1;
